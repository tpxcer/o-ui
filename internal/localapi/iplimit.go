package localapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"independent-panel/internal/engine"
	"independent-panel/internal/i18n"
	"independent-panel/internal/store"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// IP上限：每10秒读取Xray的在线IP（policy statsUserOnline，按连接计数，连接全断即下线），
// 连续超限达到宽限期才封禁最早连接的 IP，保留最新连接。出现空位时可提前解封。
const (
	ipLimitDocument     = "iplimit"
	ipLimitInterval     = 10 * time.Second
	legacyIPBanDuration = 10 * time.Minute
	ipNotifyCooldown    = 30 * time.Minute
	ipReassertEvery     = time.Minute // 定期重申封禁，防止防火墙重载冲掉规则
	maxRFC3339Unix      = 253402300799
)

type onlineIP struct {
	IP       string    `json:"ip"`
	LastSeen time.Time `json:"lastSeen"`
}

type ipBan struct {
	ClientID    string    `json:"clientId"`
	IP          string    `json:"ip"`
	Port        int       `json:"port,omitempty"`
	Protocol    string    `json:"protocol,omitempty"`
	Until       time.Time `json:"until"`
	AutoMinutes int       `json:"autoMinutes,omitempty"`
	Manual      bool      `json:"manual,omitempty"`
	Permanent   bool      `json:"permanent,omitempty"`
}

type ipLimitRecord struct {
	Penalties map[string]ipPenalty `json:"penalties,omitempty"`
	Bans      []ipBan              `json:"bans"`
	Exempt    []ipBan              `json:"exempt"` // 兼容旧记录；不再参与上限判定，下一次采样清空。
}

type trackedIP struct{ first, lastOnline time.Time }

type ipLimiter struct {
	opMu         sync.Mutex   // 串行化采样封禁与手动封禁/解封，不阻塞只读状态查询
	mu           sync.RWMutex // 仅保护内存快照和采样状态，严禁跨外部命令或数据库I/O持有
	tracked      map[string]map[string]trackedIP
	grace        map[string]ipGraceWindow // 每轮生成新表，发布后只读
	graceSeconds int
	online       map[string][]onlineIP
	onlineGen    engineGen
	sampledAt    time.Time
	sampleFailed bool
	notified     map[string]time.Time
	synced       bool
	reasserted   time.Time
	issue        string
}

func newIPLimiter() *ipLimiter {
	return &ipLimiter{tracked: map[string]map[string]trackedIP{}, online: map[string][]onlineIP{}, notified: map[string]time.Time{}}
}

func (l *ipLimiter) setIssue(issue string) {
	l.mu.Lock()
	l.issue = issue
	l.mu.Unlock()
}

func (l *ipLimiter) issueText() string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.issue
}

// 采样状态与防火墙助手独立。记录的是本代最后一次成功采样时间，不是接口请求时间。
type ipSample struct {
	grace        map[string]ipGraceWindow
	graceSeconds int
	online       map[string][]onlineIP
	state, issue string
	sampledAt    time.Time
}

func (l *ipLimiter) snapshotFor(current engineGen, now time.Time) ipSample {
	l.mu.RLock()
	defer l.mu.RUnlock()
	sample := ipSample{state: "pending", issue: l.issue, graceSeconds: l.graceSeconds}
	if !l.onlineGen.same(current) {
		return sample
	}
	sample.sampledAt = l.sampledAt
	switch {
	case l.sampleFailed:
		sample.state = "failed"
	case l.sampledAt.IsZero():
		return sample
	case now.Sub(l.sampledAt) > 3*ipLimitInterval || now.Sub(l.sampledAt) < -5*time.Second:
		sample.state = "stale"
	default:
		sample.state = "ready"
		sample.grace = l.grace
		sample.online = make(map[string][]onlineIP, len(l.online))
		for id, ips := range l.online {
			sample.online[id] = append([]onlineIP(nil), ips...)
		}
	}
	return sample
}

// 调用root防火墙助手的ban/unban/flush；测试中替换。
var runIPBan = func(ctx context.Context, args ...string) (string, error) {
	if err := ipLimitHelperReady(); err != nil {
		return "", err
	}
	return firewallCommand(ctx, args...)
}

var (
	errIPLimitHelper    = i18n.New("未安装防火墙助手（或缺少sudo），IP上限只能统计不能执行；请用新版安装脚本运行 o-ui update", "The firewall helper (or sudo) is missing, so IP limits are only counted, not enforced; run o-ui update with the new installer")
	errIPLimitHelperOld = i18n.New("防火墙助手是旧版本，不支持IP封禁；请在服务器上再运行一次 o-ui update", "The firewall helper is an old version without IP bans; run o-ui update once more on the server")
)

// ipLimitHelperReady检查助手存在且支持IP封禁（旧版安装脚本升级时会留下不含ban的旧助手）。
func ipLimitHelperReady() error {
	data, err := os.ReadFile(firewallHelper)
	if err != nil {
		return errIPLimitHelper
	}
	if !strings.Contains(string(data), "CHAIN=o-ui-iplimit") {
		return errIPLimitHelperOld
	}
	return nil
}

// 读取Xray各用户在线IP；核心未运行时返回nil。测试中替换。
var sampleOnlineIPs = func(ctx context.Context, rt *Runtime) (map[string][]onlineIP, error) {
	c, running := rt.engine.Current()
	if !running || !strings.HasPrefix(c.StatsAddress, "unix:///") {
		return nil, nil
	}
	return queryOnlineIPs(ctx, c)
}

func queryOnlineIPs(ctx context.Context, c engine.Candidate) (map[string][]onlineIP, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, c.Binary, "api", "statsonlineiplist", "--server="+c.StatsAddress, "-timeout=2", "-all")
	command.Dir = filepath.Dir(c.Binary)
	command.Env = []string{"PATH=/usr/bin:/bin"}
	var output boundedOutput
	command.Stdout = &output
	if err := command.Run(); err != nil {
		return nil, i18n.New("无法读取Xray在线IP", "Cannot read online IPs from Xray")
	}
	return parseOnlineIPs(output.Bytes())
}

func parseLastSeenTimestamp(raws ...json.RawMessage) time.Time {
	for _, raw := range raws {
		s := strings.TrimSpace(strings.Trim(strings.TrimSpace(string(raw)), `"`))
		if s == "" || s == "null" {
			continue
		}
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v <= 0 {
			continue
		}
		if v >= 1_000_000_000_000 && v <= maxRFC3339Unix*1000 {
			v /= 1000
		}
		if v > 0 && v <= maxRFC3339Unix {
			return time.Unix(v, 0)
		}
	}
	return time.Time{}
}

// parseOnlineIPs解析statsonlineiplist -all的JSON；IPv6去掉方括号，非IP条目丢弃，空值/异常对象/损坏JSON返回错误以免误判离线。
func parseOnlineIPs(data []byte) (map[string][]onlineIP, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, i18n.New("无法解析Xray在线IP", "Cannot parse online IPs from Xray")
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(trimmed, &top) != nil || top == nil {
		return nil, i18n.New("无法解析Xray在线IP", "Cannot parse online IPs from Xray")
	}
	if _, hasErr := top["error"]; hasErr {
		return nil, i18n.New("无法解析Xray在线IP", "Cannot parse online IPs from Xray")
	}
	result := map[string][]onlineIP{}
	if len(top) == 0 {
		return result, nil
	}
	rawUsers, hasUsers := top["users"]
	if !hasUsers {
		return nil, i18n.New("无法解析Xray在线IP", "Cannot parse online IPs from Xray")
	}
	var users []struct {
		Email string `json:"email"`
		IPs   []struct {
			IP        string          `json:"ip"`
			LastSeen  json.RawMessage `json:"lastSeen"`
			LastSeen2 json.RawMessage `json:"last_seen"`
		} `json:"ips"`
	}
	if trimmedUsers := bytes.TrimSpace(rawUsers); len(trimmedUsers) > 0 && string(trimmedUsers) != "null" {
		if json.Unmarshal(trimmedUsers, &users) != nil {
			return nil, i18n.New("无法解析Xray在线IP", "Cannot parse online IPs from Xray")
		}
	}
	for _, user := range users {
		for _, entry := range user.IPs {
			ip := strings.TrimSuffix(strings.TrimPrefix(entry.IP, "["), "]")
			if net.ParseIP(ip) == nil || user.Email == "" {
				continue
			}
			lastSeen := parseLastSeenTimestamp(entry.LastSeen, entry.LastSeen2)
			result[user.Email] = append(result[user.Email], onlineIP{IP: net.ParseIP(ip).String(), LastSeen: lastSeen})
		}
	}
	return result, nil
}

// decideIPLimit：skip中的IP（已完整封禁）不参与；其余在线IP按“最新连接优先”排序
// （首次出现时间晚优先，同一采样周期按最近连接时间晚优先），保留最新limit个，封禁最早连接的其余IP。
func decideIPLimit(limit int, online []onlineIP, first map[string]time.Time, skip map[string]bool) (keep, ban []string) {
	candidates := []onlineIP{}
	for _, item := range online {
		if !skip[item.IP] {
			candidates = append(candidates, item)
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if !first[a.IP].Equal(first[b.IP]) {
			return first[a.IP].After(first[b.IP])
		}
		if !a.LastSeen.Equal(b.LastSeen) {
			return a.LastSeen.After(b.LastSeen)
		}
		return a.IP < b.IP
	})
	for i, item := range candidates {
		if i < limit {
			keep = append(keep, item.IP)
		} else {
			ban = append(ban, item.IP)
		}
	}
	return keep, ban
}

func readIPLimit(ctx context.Context, s *store.Store) (ipLimitRecord, int64, error) {
	doc, err := s.ReadDocument(ctx, ipLimitDocument)
	if err != nil {
		return ipLimitRecord{}, 0, err
	}
	var record ipLimitRecord
	if string(doc.Data) != "null" && len(doc.Data) > 0 && json.Unmarshal(doc.Data, &record) != nil {
		return ipLimitRecord{}, 0, i18n.New("IP上限记录损坏", "IP limit records are corrupted")
	}
	return record, doc.Revision, nil
}

type ipEndpoint struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
}

type ipLimitTarget struct {
	Endpoints []ipEndpoint `json:"endpoints"`
	Name      string       `json:"name"`
	Limit     int          `json:"limit"`
}

func (target ipLimitTarget) matches(ban ipBan) bool {
	for _, endpoint := range target.Endpoints {
		if endpoint.Port == ban.Port && endpoint.Protocol == ban.Protocol {
			return true
		}
	}
	return false
}

func uniqueOnlineIPs(ips []onlineIP, now time.Time) []onlineIP {
	result := []onlineIP{}
	positions := map[string]int{}
	maxAllowed := now.Add(time.Minute)
	for _, item := range ips {
		ip := net.ParseIP(item.IP)
		if ip == nil {
			continue
		}
		item.IP = ip.String()
		if !item.LastSeen.IsZero() && (item.LastSeen.Year() > 9999 || item.LastSeen.After(maxAllowed)) {
			item.LastSeen = time.Time{}
		}
		if i, ok := positions[item.IP]; ok {
			if item.LastSeen.After(result[i].LastSeen) {
				result[i] = item
			}
			continue
		}
		positions[item.IP] = len(result)
		result = append(result, item)
	}
	return result
}

func ipLimitTargetsFromDraft(draft workspaceDraft) map[string]ipLimitTarget {
	targets := map[string]ipLimitTarget{}
	inbounds := map[string]inboundDraft{}
	for _, in := range draft.Inbounds {
		inbounds[in.ID] = in
	}
	for _, client := range draft.Clients {
		if !client.Enabled {
			continue
		}
		target := ipLimitTarget{Name: client.Name, Limit: client.IPLimit}
		for _, id := range client.inboundIDs() {
			in, ok := inbounds[id]
			if !ok || !in.Enabled {
				continue
			}
			protocol := "tcp"
			if in.Preset == "hy2" {
				protocol = "udp"
			}
			target.Endpoints = append(target.Endpoints, ipEndpoint{Port: in.Port, Protocol: protocol})
		}
		if len(target.Endpoints) > 0 {
			targets[client.ID] = target
		}
	}
	return targets
}

// 手动封禁也适用于没有设置IP上限的客户端；自动限制在判定时检查Limit。
func ipLimitTargets(data json.RawMessage) map[string]ipLimitTarget {
	var draft workspaceDraft
	if json.Unmarshal(data, &draft) != nil {
		return map[string]ipLimitTarget{}
	}
	return ipLimitTargetsFromDraft(draft)
}

type engineGen struct {
	running   bool
	file      string
	wsRev     int64
	startedAt time.Time
}

func (rt *Runtime) currentEngineGen() engineGen {
	cand, running := rt.engine.Current()
	if !running {
		return engineGen{}
	}
	var started time.Time
	if status := rt.engine.Status(); status.StartedAt != nil {
		started = *status.StartedAt
	}
	return engineGen{running: true, file: cand.File, wsRev: cand.WorkspaceRevision, startedAt: started}
}

func (a engineGen) same(b engineGen) bool {
	return a.running == b.running && a.file == b.file && a.wsRev == b.wsRev && a.startedAt.Equal(b.startedAt)
}

// activeIPLimitTargets优先使用运行中Xray核心对应的已应用策略快照，避免应用失败保留旧核心时混用草稿端口与旧核心在线IP。
func (rt *Runtime) activeIPLimitTargets(workspace store.Document) (map[string]ipLimitTarget, engineGen, bool) {
	cand, running := rt.engine.Current()
	gen := rt.currentEngineGen()
	if !running {
		return ipLimitTargets(workspace.Data), gen, true
	}
	if cand.WorkspaceRevision == workspace.Revision {
		return ipLimitTargets(workspace.Data), gen, true
	}
	if cand.PolicyFile != "" {
		if data, err := os.ReadFile(cand.PolicyFile); err == nil {
			var policy runtimePolicy
			if json.Unmarshal(data, &policy) == nil && policy.HasIPLimits {
				if policy.IPLimits == nil {
					policy.IPLimits = map[string]ipLimitTarget{}
				}
				return policy.IPLimits, gen, true
			}
		}
	}
	return nil, gen, false
}

func (ban ipBan) active(now time.Time) bool {
	return ban.Manual && ban.Permanent || ban.Until.After(now)
}

func sameIPBanRule(a, b ipBan) bool {
	return a.IP == b.IP && a.Port == b.Port && a.Protocol == b.Protocol
}

func sameClientIPBan(a, b ipBan) bool {
	return a.ClientID == b.ClientID && sameIPBanRule(a, b)
}

func preferIPBan(a, b ipBan, now time.Time) ipBan {
	if a.active(now) != b.active(now) {
		if b.active(now) {
			return b
		}
		return a
	}
	if a.Manual != b.Manual {
		if b.Manual {
			return b
		}
		return a
	}
	if a.Permanent != b.Permanent {
		if b.Permanent {
			return b
		}
		return a
	}
	if b.Until.After(a.Until) {
		return b
	}
	return a
}

func dedupeIPBans(bans []ipBan, now time.Time) ([]ipBan, bool) {
	if len(bans) <= 1 {
		return append([]ipBan(nil), bans...), false
	}
	result := make([]ipBan, 0, len(bans))
	deduped := false
	for _, item := range bans {
		merged := false
		for i, existing := range result {
			if sameClientIPBan(existing, item) {
				result[i] = preferIPBan(existing, item, now)
				merged = true
				deduped = true
				break
			}
		}
		if !merged {
			result = append(result, item)
		}
	}
	return result, deduped
}

func ipCoveredOnTarget(ip string, target ipLimitTarget, bans []ipBan, now time.Time) bool {
	if len(target.Endpoints) == 0 {
		return false
	}
	for _, endpoint := range target.Endpoints {
		covered := false
		for _, ban := range bans {
			if ban.active(now) && ban.IP == ip && ban.Port == endpoint.Port && ban.Protocol == endpoint.Protocol {
				covered = true
				break
			}
		}
		if !covered {
			return false
		}
	}
	return true
}

func (rt *Runtime) ipBan(ctx context.Context, action string, ban ipBan) error {
	output, err := runIPBan(ctx, action, ban.IP, strconv.Itoa(ban.Port), ban.Protocol)
	if err != nil {
		if errors.Is(err, errIPLimitHelper) || errors.Is(err, errIPLimitHelperOld) {
			return err
		}
		return i18n.Errorf("防火墙助手执行失败：%s", "The firewall helper failed: %s", output)
	}
	return nil
}

// ipLimitTick执行一次：同步/到期解封、采样在线IP、新IP离线提前解封、判定并封禁最早连接的超限IP，最后保存记录。
func (rt *Runtime) ipLimitTick(ctx context.Context, now time.Time) {
	l := rt.iplimit
	l.opMu.Lock()
	defer l.opMu.Unlock()
	record, revision, err := readIPLimit(ctx, rt.state)
	if err != nil {
		l.setIssue(err.Error())
		return
	}
	issue := ""
	note := func(err error) {
		if err != nil && issue == "" {
			issue = err.Error()
		}
	}
	workspace, err := rt.state.ReadDocument(ctx, "workspace")
	if err != nil {
		l.setIssue(i18n.T("无法读取客户端记录", "Cannot read client records"))
		return
	}
	targets, beforeGen, targetsOK := rt.activeIPLimitTargets(workspace)
	settings, settingsRevision, settingsErr := readIPLimitSettings(ctx, rt.state)
	skipDecisions := settingsErr != nil
	if settingsErr != nil {
		note(i18n.New("读取 IP 超限设置失败，已暂停自动判定", "IP limit settings unavailable. Automatic decisions paused."))
	}
	if !targetsOK {
		// 草稿未应用且旧策略快照无IP上限信息：只清理自然到期记录并展示在线IP，不按未应用草稿撤销未到期封禁，也暂停新封禁/提前解封。
		skipDecisions = true
		note(i18n.New("入站或客户端草稿尚未应用到当前核心，应用后再同步IP上限", "Inbound or client changes are not applied to the running core yet; apply before syncing IP limits"))
	}
	valid := func(ban ipBan) bool {
		if !targetsOK {
			return ban.active(now)
		}
		target, ok := targets[ban.ClientID]
		return ok && target.matches(ban) && (ban.Manual || target.Limit > 0) && ban.active(now)
	}
	originalBans := append([]ipBan(nil), record.Bans...)
	dedupedBans, changed := dedupeIPBans(record.Bans, now)
	for id, penalty := range record.Penalties {
		target, exists := targets[id]
		if now.Sub(penalty.Last) >= ipPenaltyReset || (targetsOK && (!exists || target.Limit <= 0)) {
			delete(record.Penalties, id)
			changed = true
		}
	}
	if len(record.Exempt) > 0 {
		changed = true
	}
	touchedRules := []ipBan{}
	recordTouched := func(ban ipBan) {
		for _, item := range touchedRules {
			if sameIPBanRule(item, ban) {
				return
			}
		}
		touchedRules = append(touchedRules, ban)
	}
	// 启动重建与定期重申只处理仍有效的记录，失败留待下次重试。
	wasSynced := l.synced
	reassert := !l.synced || now.Sub(l.reasserted) >= ipReassertEvery
	if !l.synced {
		_, err := runIPBan(ctx, "flush")
		note(err)
		l.synced = err == nil
	}
	expiredAutoStart := map[string]map[string]time.Time{}
	bans := make([]ipBan, 0, len(dedupedBans))
	for _, ban := range dedupedBans {
		if valid(ban) {
			if reassert {
				if err := rt.ipBan(ctx, "ban", ban); err != nil {
					note(err)
					if ctx.Err() != nil {
						l.synced = false
					}
				}
			}
			bans = append(bans, ban)
			continue
		}
		// 共享入站的另一条有效记录仍需要同一条规则，不能提前撤销。
		shared := false
		for _, other := range dedupedBans {
			if valid(other) && sameIPBanRule(ban, other) {
				shared = true
				break
			}
		}
		if !shared {
			if err := rt.ipBan(ctx, "unban", ban); err != nil {
				note(err)
				if ctx.Err() != nil {
					l.synced = false
				}
				bans = append(bans, ban) // 保留到期记录，让界面显示待解封并重试。
				continue
			}
			recordTouched(ban)
		}
		if !ban.Manual && !ban.active(now) {
			if expiredAutoStart[ban.ClientID] == nil {
				expiredAutoStart[ban.ClientID] = map[string]time.Time{}
			}
			duration := legacyIPBanDuration
			if ban.AutoMinutes > 0 {
				duration = time.Duration(ban.AutoMinutes) * time.Minute
			}
			started := ban.Until.Add(-duration)
			if prev, exists := expiredAutoStart[ban.ClientID][ban.IP]; !exists || started.After(prev) {
				expiredAutoStart[ban.ClientID][ban.IP] = started
			}
		}
		changed = true
	}
	if reassert && issue == "" {
		l.reasserted = now
	}
	type notifyEvent struct {
		clientID          string
		target            ipLimitTarget
		observed, minutes int
		keep, added       []string
	}
	events := []notifyEvent{}
	nextOnline := map[string][]onlineIP{}
	nextGrace := map[string]ipGraceWindow{}
	previousGrace := l.grace
	if !l.onlineGen.same(beforeGen) {
		previousGrace = nil
		clear(l.tracked)
	}
	keepPrevOnline := false
	online, err := sampleOnlineIPs(ctx, rt)
	sampledAt := time.Now()
	sampleFailed := err != nil || online == nil && beforeGen.running
	if sampleFailed {
		online = nil
	}
	note(err)
	if !beforeGen.same(rt.currentEngineGen()) {
		// 采样期间核心发生了切换、同文件重启或启停，丢弃跨代次采样，留待下一周期按新代次判定。
		online = nil
		keepPrevOnline = true
	}
	if online != nil {
		for clientID := range l.tracked {
			if _, ok := online["client-"+clientID]; !ok {
				online["client-"+clientID] = nil
			}
		}
		for _, ban := range bans {
			if !ban.Manual && ban.active(now) {
				if _, ok := online["client-"+ban.ClientID]; !ok {
					online["client-"+ban.ClientID] = nil
				}
			}
		}
		emails := make([]string, 0, len(online))
		for email := range online {
			emails = append(emails, email)
		}
		sort.Strings(emails)
		for _, email := range emails {
			ips := uniqueOnlineIPs(online[email], now)
			clientID, ok := strings.CutPrefix(email, "client-")
			if !ok {
				continue
			}
			if len(ips) > 0 {
				nextOnline[clientID] = ips
			}
			if skipDecisions || !beforeGen.same(rt.currentEngineGen()) {
				continue
			}
			target, limited := targets[clientID]
			onlineSet := make(map[string]bool, len(ips))
			for _, item := range ips {
				onlineSet[item.IP] = true
			}
			// 当保留的新IP离线、当前未封禁在线IP数低于上限时，自动提前解除本客户端的超限封禁（不影响手动封禁）。
			if limited && target.Limit > 0 {
				unbannedOnline := 0
				for _, item := range ips {
					if !ipCoveredOnTarget(item.IP, target, bans, now) {
						unbannedOnline++
					}
				}
				free := target.Limit - unbannedOnline
				if free > 0 {
					type autoBannedIP struct {
						ip          string
						until       time.Time
						stillOnline bool
					}
					byIP := map[string]*autoBannedIP{}
					for _, ban := range bans {
						if ban.ClientID == clientID && !ban.Manual && ban.active(now) {
							entry := byIP[ban.IP]
							if entry == nil {
								entry = &autoBannedIP{ip: ban.IP, until: ban.Until, stillOnline: onlineSet[ban.IP]}
								byIP[ban.IP] = entry
							} else if ban.Until.After(entry.until) {
								entry.until = ban.Until
							}
						}
					}
					if len(byIP) > 0 {
						candidates := make([]autoBannedIP, 0, len(byIP))
						for _, entry := range byIP {
							candidates = append(candidates, *entry)
						}
						sort.Slice(candidates, func(i, j int) bool {
							if !candidates[i].until.Equal(candidates[j].until) {
								return candidates[i].until.After(candidates[j].until)
							}
							return candidates[i].ip < candidates[j].ip
						})
						release := map[string]bool{}
						for _, cand := range candidates {
							if cand.stillOnline {
								if free <= 0 {
									continue
								}
								release[cand.ip] = true
								free--
							} else if unbannedOnline == 0 {
								release[cand.ip] = true
							} else if free > 0 {
								release[cand.ip] = true
								free--
							}
						}
						if len(release) > 0 {
							keptBans := make([]ipBan, 0, len(bans))
							for idx, ban := range bans {
								if ban.ClientID != clientID || ban.Manual || !release[ban.IP] {
									keptBans = append(keptBans, ban)
									continue
								}
								shared := false
								for otherIdx, other := range bans {
									if otherIdx == idx || (other.ClientID == clientID && !other.Manual && release[other.IP]) {
										continue
									}
									if other.active(now) && sameIPBanRule(ban, other) {
										shared = true
										break
									}
								}
								if !shared {
									if err := rt.ipBan(ctx, "unban", ban); err != nil {
										note(err)
										if ctx.Err() != nil {
											l.synced = false
										}
										keptBans = append(keptBans, ban)
										continue
									}
									recordTouched(ban)
								}
								changed = true
							}
							bans = keptBans
						}
					}
				}
			}
			skip := map[string]bool{}
			if limited {
				for _, ban := range bans {
					if ban.active(now) && ipCoveredOnTarget(ban.IP, target, bans, now) {
						skip[ban.IP] = true
					}
				}
				// 本轮刚到期解封的旧IP若仅剩封禁前的半开残留连接（无封禁后新连接时间），不在当轮立即重封。
				if expiredMap := expiredAutoStart[clientID]; len(expiredMap) > 0 {
					for _, item := range ips {
						if started, wasExpired := expiredMap[item.IP]; wasExpired && (item.LastSeen.IsZero() || !item.LastSeen.After(started)) {
							skip[item.IP] = true
						}
					}
				}
			}
			tracked := l.tracked[clientID]
			if tracked == nil {
				tracked = map[string]trackedIP{}
				l.tracked[clientID] = tracked
			}
			for _, item := range ips {
				entry, seen := tracked[item.IP]
				if !seen {
					entry.first = now
				}
				entry.lastOnline = now
				tracked[item.IP] = entry
			}
			// 确认离线后立即重置连接代次，避免旧IP断开又重连时仍沿用上次会话的旧连接时间被误当最早IP封禁。
			for ip := range tracked {
				if !onlineSet[ip] {
					delete(tracked, ip)
				}
			}
			if len(tracked) == 0 {
				delete(l.tracked, clientID)
			}
			if !limited || target.Limit <= 0 || len(ips) <= target.Limit {
				continue
			}
			first := make(map[string]time.Time, len(tracked))
			for ip, entry := range tracked {
				first[ip] = entry.first
			}
			keep, excess := decideIPLimit(target.Limit, ips, first, skip)
			if len(excess) == 0 {
				continue
			}
			window := previousGrace[clientID].observe(now, target.Limit, settingsRevision, settings.GraceSeconds)
			nextGrace[clientID] = window
			if now.Before(window.until) {
				continue
			}
			penalty, minutes := record.Penalties[clientID].next(now)
			added := []string{}
			for _, ip := range excess {
				pending := []ipBan{}
				appliedEndpoints := []ipBan{}
				failed := false
				for _, endpoint := range target.Endpoints {
					already := false
					for _, existing := range bans {
						if existing.ClientID == clientID && existing.IP == ip && existing.Port == endpoint.Port && existing.Protocol == endpoint.Protocol && existing.active(now) {
							already = true
							break
						}
					}
					if already {
						continue
					}
					ban := ipBan{ClientID: clientID, IP: ip, Port: endpoint.Port, Protocol: endpoint.Protocol, AutoMinutes: minutes, Until: now.Add(time.Duration(minutes) * time.Minute)}
					if err := rt.ipBan(ctx, "ban", ban); err != nil {
						note(err)
						if !errors.Is(err, errIPLimitHelper) && !errors.Is(err, errIPLimitHelperOld) {
							appliedEndpoints = append(appliedEndpoints, ban)
						}
						if ctx.Err() != nil {
							l.synced = false
						}
						failed = true
						break
					}
					appliedEndpoints = append(appliedEndpoints, ban)
					pending = append(pending, ban)
				}
				if failed {
					// 多端口封禁未完成或单条命令结果不确定时撤回本次尝试，保留其他有效记录仍需要的共享规则。
					for _, ban := range appliedEndpoints {
						shared := false
						for _, other := range bans {
							if other.active(now) && sameIPBanRule(ban, other) {
								shared = true
								break
							}
						}
						if !shared {
							if err := rt.ipBan(context.WithoutCancel(ctx), "unban", ban); err != nil {
								note(err)
								l.synced = false
							}
						}
					}
					continue
				}
				for _, ban := range appliedEndpoints {
					recordTouched(ban)
				}
				bans = append(bans, pending...)
				added = append(added, ip)
				changed = true
			}
			if len(added) > 0 {
				if record.Penalties == nil {
					record.Penalties = map[string]ipPenalty{}
				}
				record.Penalties[clientID] = penalty
				delete(nextGrace, clientID)
				// 部分封禁可能失败，触发时的在线数不能由成功封禁数反推。
				events = append(events, notifyEvent{clientID: clientID, target: target, observed: len(keep) + len(excess), minutes: minutes, keep: keep, added: added})
			}
		}
	}
	if changed {
		data, _ := json.Marshal(ipLimitRecord{Bans: bans, Penalties: record.Penalties})
		if _, err := rt.state.SaveDocument(ctx, ipLimitDocument, revision, data); err != nil {
			recoverCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			ok := wasSynced
			for _, rule := range touchedRules {
				restore := "unban"
				for _, old := range originalBans {
					if valid(old) && sameIPBanRule(old, rule) {
						restore = "ban"
						break
					}
				}
				if rt.ipBan(recoverCtx, restore, rule) != nil {
					ok = false
				}
			}
			cancel()
			if !ok {
				l.synced = false
			}
			issue = i18n.T("无法保存IP上限记录", "Cannot save IP limit records")
			events = nil
		}
	}
	l.mu.Lock()
	l.grace, l.graceSeconds = nextGrace, settings.GraceSeconds
	if !keepPrevOnline {
		if !l.onlineGen.same(beforeGen) {
			l.sampledAt = time.Time{}
		}
		if online != nil {
			l.sampledAt = sampledAt
		}
		l.sampleFailed = sampleFailed
		l.online = nextOnline
		l.onlineGen = beforeGen
	}
	l.issue = issue
	l.mu.Unlock()
	for _, ev := range events {
		rt.logs.Add("iplimit.ban")
		if now.Sub(l.notified[ev.clientID]) >= ipNotifyCooldown {
			l.notified[ev.clientID] = now
			notifyIPLimit(rt.state, rt, ev.target, ev.observed, ev.minutes, ev.keep, ev.added)
		}
	}
}

// notifyIPLimit经Telegram（已启用时）发送超限提醒；同一客户端30分钟内只提醒一次。
func notifyIPLimit(state *store.Store, rt *Runtime, target ipLimitTarget, observed, minutes int, keep, banned []string) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		s, _, err := readTelegram(ctx, state)
		if err != nil || !s.Enabled {
			return
		}
		lang := telegramLang()
		ports := []string{}
		for _, endpoint := range target.Endpoints {
			ports = append(ports, fmt.Sprintf("%d/%s", endpoint.Port, endpoint.Protocol))
		}
		status := telegramIPs{count: observed, limit: target.Limit}
		text := fmt.Sprintf(i18n.Pick(lang, "🚫 <b>o-ui IP 上限</b>\n👤 客户端：<code>%s</code>\n触发时：%s\n🔌 端口：%s\n⛔ 已封禁 %d 分钟：%s\n✅ 保留：%s", "🚫 <b>o-ui IP limit</b>\n👤 Client: <code>%s</code>\nAt detection: %s\n🔌 Ports: %s\n⛔ Ban duration: %d min · %s\n✅ Kept: %s"),
			html.EscapeString(target.Name), status.text(lang), strings.Join(ports, ", "), minutes, html.EscapeString(strings.Join(banned, ", ")), html.EscapeString(strings.Join(keep, ", ")))
		_, _ = telegramBroadcast(ctx, rt.telegramIdentity(s), text)
	}()
}

// RunIPLimit每10秒执行一次，直到ctx结束。
func (rt *Runtime) RunIPLimit(ctx context.Context) {
	ticker := time.NewTicker(ipLimitInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			rt.ipLimitTick(ctx, now)
		}
	}
}

type ipLimitEndpointView struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
}

type ipLimitClientView struct {
	GraceUntil *time.Time             `json:"graceUntil,omitempty"`
	Limit      *int                   `json:"limit,omitempty"`
	Online     []onlineIP             `json:"online"`
	Banned     []ipBan                `json:"banned"`
	Exempt     []ipBan                `json:"exempt"`
	Endpoints  *[]ipLimitEndpointView `json:"endpoints,omitempty"`
}

// 与网页共用生效端口和共享封禁记录。到期但尚未撤下的规则仍按封禁处理。
func (v *ipLimitClientView) activeIPCount() int {
	if v == nil {
		return 0
	}
	seen := make(map[string]bool, len(v.Online))
	for _, item := range v.Online {
		if seen[item.IP] {
			continue
		}
		covered := map[ipLimitEndpointView]bool{}
		unknown := false
		for _, ban := range v.Banned {
			if ban.IP != item.IP {
				continue
			}
			if ban.Port == 0 || ban.Protocol == "" {
				unknown = true
				break
			}
			covered[ipLimitEndpointView{Port: ban.Port, Protocol: strings.ToLower(ban.Protocol)}] = true
		}
		if unknown {
			continue
		}
		if len(covered) == 0 {
			seen[item.IP] = true
			continue
		}
		if v.Endpoints != nil {
			for _, endpoint := range *v.Endpoints {
				endpoint.Protocol = strings.ToLower(endpoint.Protocol)
				if !covered[endpoint] {
					seen[item.IP] = true
					break
				}
			}
		}
	}
	return len(seen)
}

func ipLimitClients(sample ipSample, record ipLimitRecord, targets map[string]ipLimitTarget, endpointsKnown bool, now time.Time) map[string]*ipLimitClientView {
	clients := map[string]*ipLimitClientView{}
	get := func(id string) *ipLimitClientView {
		if clients[id] == nil {
			clients[id] = &ipLimitClientView{Online: []onlineIP{}, Banned: []ipBan{}, Exempt: []ipBan{}}
		}
		return clients[id]
	}
	for id, ips := range sample.online {
		get(id).Online = ips
	}
	bans, _ := dedupeIPBans(record.Bans, now)
	for _, ban := range bans {
		get(ban.ClientID).Banned = append(get(ban.ClientID).Banned, ban)
		for id, target := range targets {
			if id != ban.ClientID && target.matches(ban) {
				get(id).Banned = append(get(id).Banned, ban)
			}
		}
	}
	if endpointsKnown {
		for id, entry := range clients {
			target, ok := targets[id]
			if ok {
				entry.Limit = &target.Limit
			}
			endpoints := make([]ipLimitEndpointView, 0, len(target.Endpoints))
			for _, ep := range target.Endpoints {
				endpoints = append(endpoints, ipLimitEndpointView{Port: ep.Port, Protocol: ep.Protocol})
			}
			entry.Endpoints = &endpoints
			if g, pending := sample.grace[id]; pending && ok && g.limit == target.Limit && g.last.Before(g.until) && entry.activeIPCount() > target.Limit {
				entry.GraceUntil = &g.until
			}
		}
	}
	return clients
}

func buildIPLimitViewPayload(sample ipSample, record ipLimitRecord, revision, workspaceRevision int64, targets map[string]ipLimitTarget, endpointsKnown bool, enforced bool, now time.Time) map[string]any {
	clients := ipLimitClients(sample, record, targets, endpointsKnown, now)
	result := map[string]any{"graceSeconds": sample.graceSeconds, "enforced": enforced, "issue": sample.issue, "clients": clients, "endpointsKnown": endpointsKnown, "revision": revision, "workspaceRevision": workspaceRevision, "serverTime": now, "sampleState": sample.state}
	if !sample.sampledAt.IsZero() {
		result["sampledAt"] = sample.sampledAt
	}
	return result
}

func registerIPLimit(mux *http.ServeMux, rt *Runtime) {
	view := func(ctx context.Context) (map[string]any, error) {
		record, revision, err := readIPLimit(ctx, rt.state)
		if err != nil {
			return nil, err
		}
		workspace, err := rt.state.ReadDocument(ctx, "workspace")
		if err != nil {
			return nil, err
		}
		targets, gen, targetsOK := rt.activeIPLimitTargets(workspace)
		now := time.Now()
		sample := rt.iplimit.snapshotFor(gen, now)
		endpointsKnown := targetsOK
		if !targetsOK {
			targets = ipLimitTargets(workspace.Data)
		}
		helperErr := ipLimitHelperReady()
		if helperErr != nil && sample.issue == "" {
			sample.issue = helperErr.Error()
		}
		return buildIPLimitViewPayload(sample, record, revision, workspace.Revision, targets, endpointsKnown, helperErr == nil, now), nil
	}
	mux.HandleFunc("GET /api/runtime/iplimit", func(w http.ResponseWriter, r *http.Request) {
		if rt == nil {
			respond(w, 503, map[string]string{"error": i18n.T("核心运行控制未启用", "Core runtime control is not enabled")})
			return
		}
		result, err := view(r.Context())
		if err != nil {
			respond(w, 500, map[string]string{"error": err.Error()})
			return
		}
		respond(w, 200, result)
	})
	for _, action := range []string{"ban", "unban"} {
		mux.HandleFunc("POST /api/runtime/iplimit/"+action, func(w http.ResponseWriter, r *http.Request) {
			if rt == nil {
				respond(w, 503, map[string]string{"error": i18n.T("核心运行控制未启用", "Core runtime control is not enabled")})
				return
			}
			var request ipBanRequest
			if !readJSON(w, r, &request, 1024) {
				return
			}
			code, err := rt.changeIPBan(r.Context(), action, request)
			if err != nil {
				respond(w, code, map[string]string{"error": err.Error()})
				return
			}
			result, err := view(r.Context())
			if err != nil {
				respond(w, 500, map[string]string{"error": err.Error()})
				return
			}
			respond(w, 200, result)
		})
	}
}

type ipBanRequest struct {
	ClientID          string `json:"clientId"`
	IP                string `json:"ip"`
	Minutes           int    `json:"minutes"`
	Confirm           bool   `json:"confirm"`
	Revision          int64  `json:"revision"`
	WorkspaceRevision int64  `json:"workspaceRevision"`
}

func (rt *Runtime) changeIPBan(ctx context.Context, action string, request ipBanRequest) (int, error) {
	ip := net.ParseIP(request.IP)
	if !request.Confirm || ip == nil || request.IP != ip.String() || !draftID.MatchString(request.ClientID) {
		return 400, i18n.New("请选择有效IP并确认本次操作", "Select a valid IP and confirm this operation")
	}
	if action == "ban" {
		switch request.Minutes {
		case 0, 10, 30, 60, 1440, 10080:
		default:
			return 400, i18n.New("请选择有效封禁时长", "Select a valid ban duration")
		}
	}
	// 与草稿保存及自动采样串行，确认后不能因关联入站变化而操作另一个端口，也不阻塞只读状态查询。
	rt.mu.Lock()
	defer rt.mu.Unlock()
	l := rt.iplimit
	l.opMu.Lock()
	defer l.opMu.Unlock()
	workspace, err := rt.state.ReadDocument(ctx, "workspace")
	if err != nil {
		return 500, err
	}
	record, revision, err := readIPLimit(ctx, rt.state)
	if err != nil {
		return 500, err
	}
	if workspace.Revision != request.WorkspaceRevision || revision != request.Revision {
		return 409, i18n.New("IP状态或客户端配置已变化，请刷新后重新确认", "IP status or client settings changed; refresh and confirm again")
	}
	if cand, running := rt.engine.Current(); running && cand.WorkspaceRevision != workspace.Revision {
		return 409, i18n.New("客户端或入站修改尚未生效，请先应用配置后再操作IP封禁", "Client or inbound changes are not applied yet; apply the configuration before changing IP bans")
	}
	targets := ipLimitTargets(workspace.Data)
	target, ok := targets[request.ClientID]
	if !ok {
		return 422, i18n.New("客户端或入站未启用，请刷新列表", "The client or inbound is not enabled; refresh the list")
	}
	now := time.Now()
	dedupedRecordBans, _ := dedupeIPBans(record.Bans, now)
	relevant := func(item ipBan) bool {
		return item.IP == request.IP && (target.matches(item) || item.ClientID == request.ClientID)
	}
	known, wasBanned := false, false
	bans := make([]ipBan, 0, len(dedupedRecordBans)+len(target.Endpoints))
	rules := []ipBan{}
	addRule := func(ban ipBan) {
		for _, item := range rules {
			if sameIPBanRule(item, ban) {
				return
			}
		}
		rules = append(rules, ban)
	}
	for _, item := range dedupedRecordBans {
		if relevant(item) {
			known, wasBanned = true, true
			addRule(item)
		} else {
			bans = append(bans, item)
		}
	}
	sample := l.snapshotFor(rt.currentEngineGen(), now)
	for _, item := range sample.online[request.ClientID] {
		if item.IP == request.IP {
			known = true
		}
	}
	if action == "unban" && !wasBanned {
		return 404, i18n.New("没有这条封禁记录，可能已到期解封", "No such ban; it may have expired")
	}
	if action == "ban" && !known {
		return 422, i18n.New("此IP不在当前客户端的在线或封禁列表中，请刷新", "This IP is not in this client's online or banned list; refresh")
	}
	if action == "ban" {
		// 旧关联的残留规则先保留，交由采样清理；新封禁只写当前目标。
		rules = nil
		for _, endpoint := range target.Endpoints {
			ban := ipBan{ClientID: request.ClientID, IP: request.IP, Port: endpoint.Port, Protocol: endpoint.Protocol, Manual: true, Permanent: request.Minutes == 0}
			if !ban.Permanent {
				ban.Until = now.Add(time.Duration(request.Minutes) * time.Minute)
			}
			bans = append(bans, ban)
			addRule(ban)
		}
		for _, item := range dedupedRecordBans {
			if relevant(item) && !target.matches(item) {
				bans = append(bans, item)
			}
		}
	}
	applied := []ipBan{}
	rollback := func() bool {
		recoverCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ok := true
		for _, rule := range applied {
			restore := "unban"
			for _, old := range dedupedRecordBans {
				if old.active(now) && sameIPBanRule(old, rule) {
					restore = "ban"
					break
				}
			}
			if rt.ipBan(recoverCtx, restore, rule) != nil {
				ok = false
			}
		}
		if !ok {
			l.synced = false
			l.setIssue(i18n.T("IP操作保存与回退失败，正在重新同步防火墙，请刷新检查", "Saving and rollback failed; the firewall is being resynchronized, refresh to check"))
		}
		return ok
	}
	for _, rule := range rules {
		if err := rt.ipBan(ctx, action, rule); err != nil {
			// 单条命令失败可能处于跨后端部分生效状态，先尽力恢复该条原状；恢复也失败则标记重同步。
			if !errors.Is(err, errIPLimitHelper) && !errors.Is(err, errIPLimitHelperOld) {
				recoverCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				restore := "unban"
				for _, old := range dedupedRecordBans {
					if old.active(now) && sameIPBanRule(old, rule) {
						restore = "ban"
						break
					}
				}
				if rt.ipBan(recoverCtx, restore, rule) != nil {
					l.synced = false
				}
				cancel()
			} else if ctx.Err() != nil {
				l.synced = false
			}
			l.setIssue(err.Error())
			if !rollback() {
				return 500, errors.New(l.issueText())
			}
			return 502, err
		}
		applied = append(applied, rule)
	}
	data, _ := json.Marshal(ipLimitRecord{Bans: bans, Penalties: record.Penalties})
	if _, err := rt.state.SaveDocument(ctx, ipLimitDocument, revision, data); err != nil {
		if !rollback() {
			return 500, errors.New(l.issueText())
		}
		return 500, i18n.New("IP操作未保存，已恢复原规则，请刷新后重试", "IP change was not saved; the previous rule was restored, refresh and retry")
	}
	l.setIssue("")
	return 200, nil
}
