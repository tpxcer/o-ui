package localapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"independent-panel/internal/config"
	"independent-panel/internal/i18n"
	"independent-panel/internal/traffic"
	"io"
	"math/big"
	mathrand "math/rand/v2"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Telegram机器人交互（参照OUI的管理菜单）：长轮询getUpdates，只响应设置里的管理员Chat ID。
// /start显示按钮菜单；查询类按钮只读，启停客户端、一键创建入站、重启Xray、升级面板会保存并生效。

type tgChat struct {
	ID int64 `json:"id"`
}

type tgUpdate struct {
	UpdateID int64 `json:"update_id"`
	Message  *struct {
		Chat tgChat `json:"chat"`
		Text string `json:"text"`
	} `json:"message"`
	Callback *struct {
		ID      string `json:"id"`
		Data    string `json:"data"`
		Message *struct {
			Chat tgChat `json:"chat"`
		} `json:"message"`
	} `json:"callback_query"`
}

type tgButton struct {
	Text  string `json:"text"`
	Data  string `json:"callback_data"`
	Style string `json:"style,omitempty"`
}

// telegramRequest调用Bot API并解析result；与telegramCall一样不回传含令牌的网络错误原文。
func telegramRequest(ctx context.Context, token, method string, payload any, result any) error {
	data, _ := json.Marshal(payload)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, telegramAPIBase+"/bot"+token+"/"+method, bytes.NewReader(data))
	if err != nil {
		return i18n.New("Telegram请求无效", "Invalid Telegram request")
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := telegramHTTP.Do(request)
	if err != nil {
		return i18n.New("无法连接Telegram，请确认服务器能访问api.telegram.org", "Cannot reach Telegram; check that the server can reach api.telegram.org")
	}
	defer response.Body.Close()
	var body struct {
		OK          bool            `json:"ok"`
		Description string          `json:"description"`
		Result      json.RawMessage `json:"result"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 4<<20)).Decode(&body) != nil || !body.OK {
		return i18n.Errorf("Telegram拒绝了请求（%d）", "Telegram rejected the request (%d)", response.StatusCode)
	}
	if result != nil {
		return json.Unmarshal(body.Result, result)
	}
	return nil
}

func telegramReply(ctx context.Context, token, chat, text string, keyboard [][]tgButton) {
	payload := map[string]any{"chat_id": chat, "text": text, "parse_mode": "HTML", "disable_web_page_preview": true}
	if len(keyboard) > 0 {
		payload["reply_markup"] = map[string]any{"inline_keyboard": keyboard}
	}
	_ = telegramRequest(ctx, token, "sendMessage", payload, nil)
}

// RunTelegramBot在机器人启用时长轮询消息，令牌改变时重新开始；启动时跳过积压的旧消息，避免重放旧操作。
func (rt *Runtime) RunTelegramBot(ctx context.Context) {
	var offset int64
	token := ""
	wait := func(d time.Duration) bool {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(d):
			return true
		}
	}
	for ctx.Err() == nil {
		s, _, err := readTelegram(ctx, rt.state)
		if err != nil || !s.Enabled || s.Token == "" {
			token = ""
			if !wait(30 * time.Second) {
				return
			}
			continue
		}
		if s.Token != token {
			var backlog []tgUpdate
			if telegramRequest(ctx, s.Token, "getUpdates", map[string]any{"offset": -1, "timeout": 0}, &backlog) != nil {
				if !wait(15 * time.Second) {
					return
				}
				continue
			}
			offset = 0
			if len(backlog) > 0 {
				offset = backlog[len(backlog)-1].UpdateID + 1
			}
			token = s.Token
			lang := telegramLang()
			_ = telegramRequest(ctx, token, "setMyCommands", map[string]any{"commands": []map[string]string{
				{"command": "start", "description": i18n.Pick(lang, "打开管理菜单", "Open the admin menu")},
				{"command": "status", "description": i18n.Pick(lang, "服务器与 Xray 状态", "Server and Xray status")},
				{"command": "id", "description": i18n.Pick(lang, "查看本聊天的 Chat ID", "Show this chat's ID")},
			}}, nil)
		}
		var updates []tgUpdate
		poll, cancel := context.WithTimeout(ctx, 40*time.Second)
		err = telegramRequest(poll, token, "getUpdates", map[string]any{"offset": offset, "timeout": 25, "allowed_updates": []string{"message", "callback_query"}}, &updates)
		cancel()
		if err != nil {
			if !wait(10 * time.Second) {
				return
			}
			continue
		}
		for _, update := range updates {
			offset = update.UpdateID + 1
			rt.handleTelegram(ctx, s, update)
		}
	}
}

func (rt *Runtime) handleTelegram(ctx context.Context, s telegramSettings, update tgUpdate) {
	s = rt.telegramIdentity(s)
	lang := telegramLang()
	say := func(zh, en string) string { return i18n.Pick(lang, zh, en) }
	var chat, text, data string
	switch {
	case update.Message != nil:
		chat, text = strconv.FormatInt(update.Message.Chat.ID, 10), strings.TrimSpace(update.Message.Text)
	case update.Callback != nil && update.Callback.Message != nil:
		chat, data = strconv.FormatInt(update.Callback.Message.Chat.ID, 10), update.Callback.Data
		_ = telegramRequest(ctx, s.Token, "answerCallbackQuery", map[string]any{"callback_query_id": update.Callback.ID}, nil)
	default:
		return
	}
	command := ""
	if fields := strings.Fields(text); len(fields) > 0 {
		command = strings.ToLower(strings.SplitN(fields[0], "@", 2)[0])
	}
	if command == "/id" {
		telegramReply(ctx, s.Token, chat, say("🆔 本聊天的 Chat ID：", "🆔 This chat's ID: ")+"<code>"+chat+"</code>", nil)
		return
	}
	if !slices.Contains(s.chats(), chat) {
		if command == "/start" {
			telegramReply(ctx, s.Token, chat, say("⛔ 未授权。请把 Chat ID ", "⛔ Not authorized. Add Chat ID ")+"<code>"+chat+"</code>"+say(" 加到面板“面板设置 → Telegram”的管理员 Chat ID 里。", " to the admin chat IDs under Panel settings → Telegram."), nil)
		}
		return
	}
	switch {
	case command == "/start" || command == "/help" || command == "/menu" || data == "m":
		telegramReply(ctx, s.Token, chat, s.identify(say("🤖 <b>o-ui 管理菜单</b>\n👇 请选择：", "🤖 <b>o-ui admin menu</b>\n👇 Choose an action:")), rt.telegramMenu(lang))
	case command == "/status" || data == "st":
		telegramReply(ctx, s.Token, chat, s.identify(rt.telegramStatus(ctx, lang)), backButton(lang))
	case data != "":
		rt.telegramAction(ctx, s, chat, data, lang)
	}
}

func (rt *Runtime) telegramMenu(lang string) [][]tgButton {
	say := func(zh, en string) string { return i18n.Pick(lang, zh, en) }
	return [][]tgButton{
		{{Text: say("📊 服务器状态", "📊 Status"), Data: "st"}, {Text: say("📈 流量排行", "📈 Traffic ranking"), Data: "rk"}},
		{{Text: say("🟢 在线客户端", "🟢 Online clients"), Data: "on"}, {Text: say("⏳ 即将到期/耗尽", "⏳ Expiring / low quota"), Data: "ds"}},
		{{Text: say("📋 入站列表", "📋 Inbounds"), Data: "ib"}, {Text: say("👤 客户端", "👤 Clients"), Data: "cl:0"}},
		{{Text: say("⚡ 一键创建入站", "⚡ Quick create inbound"), Data: "qc"}, {Text: say("💾 立即备份", "💾 Back up now"), Data: "bk"}},
		{{Text: say("🔄 重启 Xray", "🔄 Restart Xray"), Data: "rx"}, {Text: say("⬆️ 检测更新", "⬆️ Check for updates"), Data: "up"}},
	}
}

func backButton(lang string) [][]tgButton {
	return [][]tgButton{{{Text: i18n.Pick(lang, "🏠 返回菜单", "🏠 Menu"), Data: "m"}}}
}

// telegramData读取入站草稿与流量账本；只读，不需要rt.mu。
func (rt *Runtime) telegramData(ctx context.Context, live bool) (workspaceDraft, int64, map[string]trafficSnapshot, error) {
	doc, err := rt.state.ReadDocument(ctx, "workspace")
	if err != nil {
		return workspaceDraft{}, 0, nil, err
	}
	var draft workspaceDraft
	if string(doc.Data) != "null" && len(doc.Data) > 0 && json.Unmarshal(doc.Data, &draft) != nil {
		return draft, 0, nil, i18n.New("入站草稿损坏", "Inbound draft is corrupted")
	}
	ledger, _, err := rt.ledger(ctx)
	if err != nil {
		return draft, doc.Revision, nil, err
	}
	candidate, running := rt.engine.Current()
	now := time.Now()
	collecting := live && running && candidate.StatsAddress != ""
	var views map[string]*ipLimitClientView
	var sample ipSample
	if collecting {
		targets, gen, known := rt.activeIPLimitTargets(doc)
		if !known {
			targets = ipLimitTargetsFromDraft(draft)
		}
		sample = rt.iplimit.snapshotFor(gen, now)
		if sample.state == "ready" && gen.running && ledger.SampledAt != nil && now.Sub(*ledger.SampledAt) >= -5*time.Second && now.Sub(*ledger.SampledAt) <= 10*time.Second {
			if record, _, err := readIPLimit(ctx, rt.state); err == nil {
				views = ipLimitClients(sample, record, targets, known, now)
			}
		}
	}
	snapshots := telegramSnapshots(draft, ledger, views, running, collecting, now)
	// 会话仍保留采样到的地址，超限只看同一份快照里未封禁的同时在线数。
	for id, ips := range sample.online {
		if entry, ok := snapshots[id]; ok {
			entry.sampledIPs = ips
			snapshots[id] = entry
		}
	}
	return draft, doc.Revision, snapshots, nil
}

// 机器人查询只认活跃 IP，上下线通知仍用近期流量启动会话。
func telegramSnapshots(draft workspaceDraft, ledger traffic.Ledger, views map[string]*ipLimitClientView, running, collecting bool, now time.Time) map[string]trafficSnapshot {
	var available map[string]ipLimitTarget
	if views != nil {
		available = ipLimitTargetsFromDraft(draft)
	}
	traffic := map[string]trafficSnapshot{}
	for _, client := range draft.Clients {
		count := ledger.Totals[client.ID]
		seen := ledger.LastOnline[client.ID]
		_, enabled := available[client.ID]
		limit := clientLimit{Quota: quotaBytes(client.QuotaGB), ExpiresAt: client.ExpiresAt}
		ips := telegramIPs{limit: client.IPLimit, unknown: collecting && views == nil}
		if view := views[client.ID]; view != nil {
			if view.Limit != nil {
				ips.limit = *view.Limit
			} else {
				ips.limit = -1 // 无法确定当前核心实际生效的上限。
			}
			ips.count = view.activeIPCount()
			ips.inGrace = view.GraceUntil != nil && ips.overLimit()
			for _, ban := range view.Banned {
				if ips.limit > 0 && ban.ClientID == client.ID && !ban.Manual && ban.active(now) {
					ips.autoBanned = true
					break
				}
			}
		}
		traffic[client.ID] = trafficSnapshot{
			up: count.Uplink, down: count.Downlink, lastOnline: seen,
			recentTraffic: running && !seen.IsZero() && now.Sub(seen) <= 2*time.Minute,
			online:        enabled && !blocked(limit, count, now) && ips.count > 0,
			telegramIPs:   ips,
		}
	}
	return traffic
}

type trafficSnapshot struct {
	telegramIPs
	sampledIPs    []onlineIP
	up, down      uint64
	lastOnline    time.Time
	online        bool
	recentTraffic bool // 仅用于上下线通知的流量防抖。
}

type telegramIPs struct {
	count, limit                 int
	unknown, autoBanned, inGrace bool
}

func (ips telegramIPs) overLimit() bool {
	return !ips.unknown && ips.limit > 0 && ips.count > ips.limit
}

func (ips telegramIPs) text(lang string) string {
	count, limit := strconv.Itoa(ips.count), strconv.Itoa(ips.limit)
	if ips.unknown {
		count = "—"
	}
	if ips.limit == 0 {
		limit = "∞"
	} else if ips.limit < 0 {
		limit = "—"
	}
	label := count + " / " + limit + i18n.Pick(lang, " 在线 IP", " online IPs")
	if ips.inGrace {
		return "🟡 " + label + i18n.Pick(lang, " · 宽限中", " · Grace period")
	}
	if ips.overLimit() {
		return "🔴 <b>" + label + i18n.Pick(lang, " · 超限", " · Over limit") + "</b>"
	}
	if ips.autoBanned {
		return label + " · 🔴 <b>" + i18n.Pick(lang, "超限已封禁", "Banned for IP limit") + "</b>"
	}
	return label
}

func onlineUnknown(traffic map[string]trafficSnapshot) bool {
	for _, t := range traffic {
		if t.unknown {
			return true
		}
	}
	return false
}

// humanBytes与网页一致按十进制自动单位。
func humanBytes(n uint64) string {
	units := []string{"B", "KB", "MB", "GB", "TB"}
	value, unit := float64(n), 0
	for value >= 1000 && unit < len(units)-1 {
		value /= 1000
		unit++
	}
	if unit == 0 {
		return strconv.FormatUint(n, 10) + " B"
	}
	text := strconv.FormatFloat(value, 'f', 2, 64)
	if value >= 100 {
		text = strconv.FormatFloat(value, 'f', 0, 64)
	} else if value >= 10 {
		text = strconv.FormatFloat(value, 'f', 1, 64)
	}
	if strings.Contains(text, ".") {
		text = strings.TrimRight(strings.TrimRight(text, "0"), ".")
	}
	return text + " " + units[unit]
}

func presetLabel(preset string) string {
	return map[string]string{"hy2": "HY2", "reality": "Reality", "xhttp-tls": "XHTTP-TLS", "xhttp-reality": "XHTTP-Reality"}[preset]
}

func (rt *Runtime) telegramStatus(ctx context.Context, lang string) string {
	rt.mu.Lock()
	report := rt.telegramReport(ctx, time.Now())
	rt.mu.Unlock()
	lines := []string{strings.Replace(report, i18n.Pick(lang, "o-ui 状态报告", "o-ui status report"), i18n.Pick(lang, "o-ui 服务器状态", "o-ui server status"), 1)}
	if node, _ := rt.business.network(); node != nil && node.Upload != nil && node.Download != nil {
		lines = append(lines, fmt.Sprintf(i18n.Pick(lang, "⚡ 节点网速：🔼 %s/s · 🔽 %s/s", "⚡ Node speed: 🔼 %s/s · 🔽 %s/s"), humanBytes(uint64(*node.Upload)), humanBytes(uint64(*node.Download))))
	}
	if nic := rt.monitor.Snapshot().Network; nic != nil && nic.Upload != nil && nic.Download != nil {
		lines = append(lines, fmt.Sprintf(i18n.Pick(lang, "📶 网卡总速度：🔼 %s/s · 🔽 %s/s", "📶 NIC speed: 🔼 %s/s · 🔽 %s/s"), humanBytes(uint64(*nic.Upload)), humanBytes(uint64(*nic.Download))))
	}
	if _, _, traffic, err := rt.telegramData(ctx, true); err == nil {
		online, over, grace := 0, 0, 0
		for _, t := range traffic {
			if t.online {
				online++
				if t.inGrace {
					grace++
				} else if t.overLimit() {
					over++
				}
			}
		}
		if onlineUnknown(traffic) {
			lines = append(lines, i18n.Pick(lang, "🟠 在线状态暂不可用", "🟠 Online status unavailable"))
		} else {
			lines = append(lines, fmt.Sprintf(i18n.Pick(lang, "🟢 在线客户端：%d 个", "🟢 Online clients: %d"), online))
			if grace > 0 {
				lines = append(lines, fmt.Sprintf(i18n.Pick(lang, "🟡 IP 宽限中：%d 个客户端", "🟡 IP grace period: %d clients"), grace))
			}
			if over > 0 {
				lines = append(lines, fmt.Sprintf(i18n.Pick(lang, "🔴 <b>IP 超限：%d 个客户端</b>", "🔴 <b>Over IP limit: %d clients</b>"), over))
			}
		}
	}
	return strings.Join(lines, "\n")
}

func (rt *Runtime) telegramAction(ctx context.Context, s telegramSettings, chat, data, lang string) {
	say := func(zh, en string) string { return i18n.Pick(lang, zh, en) }
	s = rt.telegramIdentity(s)
	reply := func(text string, keyboard [][]tgButton) {
		telegramReply(ctx, s.Token, chat, s.identify(text), keyboard)
	}
	failed := func(prefix string, err error) {
		reply("❌ "+prefix+html.EscapeString(i18n.Translate(err.Error(), lang)), backButton(lang))
	}
	action, argument, _ := strings.Cut(data, ":")
	draft, revision, traffic, err := rt.telegramData(ctx, action == "on" || action == "cl" || action == "c")
	if err != nil && action != "bk" && action != "rx" && action != "rxc" && action != "up" && action != "upc" {
		failed(say("读取数据失败：", "Failed to read data: "), err)
		return
	}
	inboundName := map[string]string{}
	for _, in := range draft.Inbounds {
		inboundName[in.ID] = in.Name
	}
	linkedNames := func(client clientDraft) string {
		names := []string{}
		for _, id := range client.inboundIDs() {
			names = append(names, inboundName[id])
		}
		return strings.Join(names, ", ")
	}
	switch action {
	case "rk":
		clients := append([]clientDraft{}, draft.Clients...)
		sort.Slice(clients, func(i, j int) bool {
			a, b := traffic[clients[i].ID], traffic[clients[j].ID]
			return a.up+a.down > b.up+b.down
		})
		lines := []string{say("📈 <b>流量排行</b>（累计）", "📈 <b>Traffic ranking</b> (total)")}
		for i, client := range clients {
			if i == 15 {
				break
			}
			rank := strconv.Itoa(i+1) + "."
			if i < 3 {
				rank = []string{"🥇", "🥈", "🥉"}[i]
			}
			t := traffic[client.ID]
			lines = append(lines, fmt.Sprintf("%s <b>%s</b> · <code>%s</code>\n      🔼 %s · 🔽 %s", rank, html.EscapeString(client.Name), humanBytes(t.up+t.down), humanBytes(t.up), humanBytes(t.down)))
		}
		if len(clients) == 0 {
			lines = append(lines, say("📭 还没有客户端", "📭 No clients yet"))
		}
		reply(strings.Join(lines, "\n"), backButton(lang))
	case "on":
		if onlineUnknown(traffic) {
			reply(say("🟠 在线状态暂不可用，请稍后重试。", "🟠 Online status unavailable. Try again later."), backButton(lang))
			return
		}
		lines := []string{say("🟢 <b>在线客户端</b>（有未封禁的在线 IP）", "🟢 <b>Online clients</b> (active, unblocked IPs)")}
		for _, client := range draft.Clients {
			if t := traffic[client.ID]; t.online {
				line := fmt.Sprintf("👤 <b>%s</b> · 📍 %s", html.EscapeString(client.Name), html.EscapeString(linkedNames(client)))
				if t.overLimit() || t.autoBanned {
					line += "\n" + t.text(lang)
				}
				lines = append(lines, line)
			}
		}
		if len(lines) == 1 {
			lines = append(lines, say("😴 当前没有在线客户端", "😴 No client is online"))
		}
		reply(strings.Join(lines, "\n"), backButton(lang))
	case "ds":
		lines := []string{say("⏳ <b>即将到期或流量快用完</b>\n（3 天内到期或已用 80% 以上）", "⏳ <b>Expiring or low on quota</b>\n(expiring within 3 days or 80%+ used)")}
		now := time.Now()
		for _, client := range draft.Clients {
			if !client.Enabled {
				continue
			}
			t, notes := traffic[client.ID], []string{}
			if client.ExpiresAt != nil && time.UnixMilli(*client.ExpiresAt).Before(now.Add(72*time.Hour)) {
				notes = append(notes, say("📅 到期 ", "📅 expires ")+time.UnixMilli(*client.ExpiresAt).Format("2006-01-02 15:04"))
			}
			if quota := quotaBytes(client.QuotaGB); quota > 0 && (t.up+t.down)*100 >= quota*80 {
				notes = append(notes, fmt.Sprintf("📊 %s / %s", humanBytes(t.up+t.down), humanBytes(quota)))
			}
			if len(notes) > 0 {
				lines = append(lines, fmt.Sprintf("👤 <b>%s</b>\n      %s", html.EscapeString(client.Name), strings.Join(notes, " · ")))
			}
		}
		if len(lines) == 1 {
			lines = append(lines, say("✅ 没有即将到期或流量快用完的客户端", "✅ No client is expiring soon or low on quota"))
		}
		reply(strings.Join(lines, "\n"), backButton(lang))
	case "ib":
		ledger, _, ledgerErr := rt.ledger(ctx)
		if ledgerErr != nil {
			failed(say("读取数据失败：", "Failed to read data: "), ledgerErr)
			return
		}
		lines := []string{say("📋 <b>入站列表</b>（🟢 启用 · ⛔ 停用）", "📋 <b>Inbounds</b> (🟢 on · ⛔ off)")}
		for _, in := range draft.Inbounds {
			var total uint64
			count := 0
			for _, client := range draft.Clients {
				if client.linkedTo(in.ID) {
					count++
				}
			}
			if ledger.Inbounds != nil {
				total = ledger.Inbounds.Totals[in.ID].Total()
			}
			state := "🟢"
			if !in.Enabled {
				state = "⛔"
			}
			transport := "TCP"
			if in.Preset == "hy2" {
				transport = "UDP"
			}
			port := fmt.Sprintf("🔌 %s/%d", transport, in.Port)
			if in.PortHopping != "" {
				port += say(" · 🔀 跳跃 ", " · 🔀 hopping ") + in.PortHopping
			}
			usage := say("未采集", "Not collected")
			if ledger.Inbounds != nil && ledger.Inbounds.SampledAt != nil {
				usage = humanBytes(total)
			}
			lines = append(lines, fmt.Sprintf(say("%s <b>%s</b>\n      🧩 %s · %s\n      👥 %d 个客户端 · 🚦 %s", "%s <b>%s</b>\n      🧩 %s · %s\n      👥 %d clients · 🚦 %s"), state, html.EscapeString(in.Name), presetLabel(in.Preset), port, count, usage))
		}
		if len(draft.Inbounds) == 0 {
			lines = append(lines, say("📭 还没有入站，可用“一键创建入站”", "📭 No inbounds yet; use Quick create inbound"))
		}
		reply(strings.Join(lines, "\n"), backButton(lang))
	case "cl":
		page, _ := strconv.Atoi(argument)
		const size = 8
		if page < 0 || page*size >= len(draft.Clients) {
			page = 0
		}
		keyboard := [][]tgButton{}
		for i := page * size; i < len(draft.Clients) && i < (page+1)*size; i++ {
			client := draft.Clients[i]
			keyboard = append(keyboard, []tgButton{clientListButton(client, traffic[client.ID], lang)})
		}
		nav := []tgButton{}
		if page > 0 {
			nav = append(nav, tgButton{Text: say("⬅️ 上一页", "⬅️ Prev"), Data: "cl:" + strconv.Itoa(page-1)})
		}
		if (page+1)*size < len(draft.Clients) {
			nav = append(nav, tgButton{Text: say("下一页 ➡️", "Next ➡️"), Data: "cl:" + strconv.Itoa(page+1)})
		}
		if len(nav) > 0 {
			keyboard = append(keyboard, nav)
		}
		keyboard = append(keyboard, backButton(lang)...)
		title := fmt.Sprintf(say("👤 <b>客户端</b>（共 %d 个）\n🟢 在线 · ⚪ 离线 · ⛔ 停用", "👤 <b>Clients</b> (%d total)\n🟢 online · ⚪ offline · ⛔ disabled"), len(draft.Clients))
		if onlineUnknown(traffic) {
			title += say("\n🟠 在线状态暂不可用", "\n🟠 Online status unavailable")
		}
		if len(draft.Clients) == 0 {
			title = say("📭 还没有客户端", "📭 No clients yet")
		}
		reply(title, keyboard)
	case "c":
		client, ok := findClient(draft, argument)
		if !ok {
			reply(say("❌ 客户端不存在或已删除", "❌ The client does not exist or was deleted"), backButton(lang))
			return
		}
		reply(clientDetail(client, linkedNames(client), traffic[client.ID], lang), clientButtons(client, lang))
	case "ct":
		client, ok := findClient(draft, argument)
		if !ok {
			reply(say("❌ 客户端不存在或已删除", "❌ The client does not exist or was deleted"), backButton(lang))
			return
		}
		result, err := rt.botSaveWorkspace(ctx, func(next *workspaceDraft) error {
			for i := range next.Clients {
				if next.Clients[i].ID == client.ID {
					next.Clients[i].Enabled = !next.Clients[i].Enabled
					return nil
				}
			}
			return i18n.New("客户端不存在或已删除", "The client does not exist or was deleted")
		})
		if err != nil {
			failed(say("操作失败：", "Failed: "), err)
			return
		}
		client.Enabled = !client.Enabled
		verb := say("✅ 已启用", "✅ Enabled")
		if !client.Enabled {
			verb = say("⛔ 已停用", "⛔ Disabled")
		}
		reply(verb+" <b>"+html.EscapeString(client.Name)+"</b>\n"+appliedText(result, lang), clientButtons(client, lang))
	case "cn":
		rt.mu.Lock()
		connection, err := rt.connection(ctx, connectionRequest{ClientID: argument, WorkspaceRevision: revision})
		rt.mu.Unlock()
		if err != nil {
			failed(say("无法生成节点链接：", "Cannot build the node link: "), err)
			return
		}
		reply(say("🔗 <b>节点链接</b>（点击复制）\n", "🔗 <b>Node link</b> (tap to copy)\n")+"<code>"+html.EscapeString(connection.Link)+"</code>", backButton(lang))
	case "qc":
		reply(say("⚡ <b>一键创建入站</b>\n🎲 自动选端口、生成客户端，保存即生效\n🔐 TLS 类需要面板证书\n⚠️ 保存会重启 Xray，经本机节点的连接（包括 Telegram）会短暂断开", "⚡ <b>Quick create inbound</b>\n🎲 Port and client are generated, applied on save\n🔐 TLS types need the panel certificate\n⚠️ Saving restarts Xray; connections through this server (Telegram included) drop briefly"),
			append([][]tgButton{{{Text: "Hysteria2", Data: "q:hy2"}, {Text: "VLESS Reality Vision", Data: "q:reality"}}, {{Text: "VLESS XHTTP TLS", Data: "q:xhttp-tls"}, {Text: "VLESS XHTTP Reality", Data: "q:xhttp-reality"}}}, backButton(lang)...))
	case "q":
		name, clientID, result, err := rt.botQuickCreate(ctx, argument, lang)
		if err != nil {
			failed(say("创建失败：", "Create failed: "), err)
			return
		}
		reply(say("✅ 已创建 ", "✅ Created ")+"<b>"+html.EscapeString(name)+"</b>\n"+appliedText(result, lang), append([][]tgButton{{{Text: say("🔗 节点链接", "🔗 Node link"), Data: "cn:" + clientID}}}, backButton(lang)...))
	case "bk":
		if !rt.backupMu.TryLock() {
			reply(say("⏳ 备份正在进行，请稍后再试", "⏳ A backup is running; try again later"), backButton(lang))
			return
		}
		// 备份只读数据并查询一次流量计数，不重启Xray；文件附带返回菜单按钮。
		rt.mu.Lock()
		name, file, err := rt.exportBackup(ctx, s.BackupPassword)
		rt.mu.Unlock()
		rt.backupMu.Unlock()
		if err != nil {
			failed(say("备份失败：", "Backup failed: "), err)
			return
		}
		if err := telegramDocumentSend(ctx, s.Token, chat, name, file, s.identify(backupCaption(time.Now(), s.BackupPassword != "", lang)), backButton(lang)); err != nil {
			failed(say("备份文件发送失败：", "Failed to send the backup file: "), err)
		}
	case "rx":
		reply(say("🔄 <b>重启 Xray</b>\n⚠️ 按已保存配置重启，现有连接会短暂断开。确认重启？", "🔄 <b>Restart Xray</b>\n⚠️ Restarts with the saved configuration; existing connections drop briefly. Restart?"), [][]tgButton{{{Text: say("✅ 确认重启", "✅ Restart"), Data: "rxc"}, {Text: say("✖️ 取消", "✖️ Cancel"), Data: "m"}}})
	case "rxc":
		rt.mu.Lock()
		err := rt.applySaved(ctx)
		status := rt.runtimeView(lang)
		rt.mu.Unlock()
		if err != nil {
			failed(say("重启失败：", "Restart failed: "), err)
			return
		}
		if !status.Running {
			reply(say("Xray 未运行，请检查有效入站和最近异常。", "Xray is stopped. Check active inbounds and the last incident."), backButton(lang))
			return
		}
		reply(fmt.Sprintf(say("🔄 <b>Xray 已重启</b>\n📡 版本：%s\n📋 代理入站：%d 条", "🔄 <b>Xray restarted</b>\n📡 Version: %s\n📋 Proxy inbounds: %d"), html.EscapeString(status.Version), status.Inbounds)+"\n🔎 "+html.EscapeString(status.Check.summary(lang)), backButton(lang))
	case "up", "upc":
		current := html.EscapeString(installedVersion())
		release, err := fetchLatestRelease(ctx)
		if err != nil {
			reply(say("❌ 无法连接 GitHub 检查更新", "❌ Cannot reach GitHub to check for updates"), backButton(lang))
			return
		}
		latest, changes := release.tag, releaseChanges(release.notes, lang)
		if !newerVersion(latest, installedVersion()) {
			reply(fmt.Sprintf(say("✅ 当前已是最新版本 <code>%s</code>", "✅ Already on the latest version <code>%s</code>"), current), backButton(lang))
			return
		}
		latest = html.EscapeString(latest)
		if !upgradeReady() {
			reply(fmt.Sprintf(say("⬆️ 发现新版本 <b>%s</b>（当前 %s）\n🛠 服务器上还没有网页升级助手，请先在服务器上运行一次 <code>o-ui update</code>", "⬆️ New version <b>%s</b> (current %s)\n🛠 The web update helper is not installed; run <code>o-ui update</code> on the server once"), latest, current)+changes, backButton(lang))
			return
		}
		if action == "up" {
			reply(fmt.Sprintf(say("⬆️ 发现新版本 <b>%s</b>（当前 %s）\n⚠️ 升级期间面板与代理会短暂中断，要立即升级吗？", "⬆️ New version <b>%s</b> (current %s)\n⚠️ The panel and proxies drop briefly during the update. Update now?"), latest, current)+changes, [][]tgButton{{{Text: say("🚀 立即升级", "🚀 Update now"), Data: "upc"}, {Text: say("✖️ 取消", "✖️ Cancel"), Data: "m"}}})
			return
		}
		if output, err := runUpgrade(ctx); err != nil {
			reply(say("❌ 启动升级失败：", "❌ Failed to start the update: ")+html.EscapeString(output), backButton(lang))
			return
		}
		reply(fmt.Sprintf(say("🚀 已开始升级到 <b>%s</b>，约一分钟后面板恢复。", "🚀 Updating to <b>%s</b>; the panel is back in about a minute."), latest), nil)
	}
}

// releaseChanges把本次更新的主要内容排成机器人消息的一段，按界面语言取用；没有要点时为空。
func releaseChanges(notes []releaseNote, lang string) string {
	if len(notes) == 0 {
		return ""
	}
	lines := []string{"", i18n.Pick(lang, "📝 <b>本次更新</b>", "📝 <b>In this release</b>")}
	for _, note := range notes {
		lines = append(lines, "• "+html.EscapeString(i18n.Pick(lang, note.Zh, note.En)))
	}
	return strings.Join(lines, "\n")
}

func findClient(draft workspaceDraft, id string) (clientDraft, bool) {
	for _, client := range draft.Clients {
		if client.ID == id {
			return client, true
		}
	}
	return clientDraft{}, false
}

func clientListButton(client clientDraft, t trafficSnapshot, lang string) tgButton {
	button := tgButton{Data: "c:" + client.ID}
	mark := "⚪"
	switch {
	case !client.Enabled:
		mark = "⛔"
	case t.unknown:
		mark = "🟠"
	case t.inGrace:
		button.Text = fmt.Sprintf(i18n.Pick(lang, "🟡 %s · 宽限中 %d/%d", "🟡 %s · Grace period %d/%d"), client.Name, t.count, t.limit)
		return button
	case t.overLimit():
		button.Style = "danger"
		button.Text = fmt.Sprintf(i18n.Pick(lang, "🔴 %s · IP 超限 %d/%d", "🔴 %s · Over IP limit %d/%d"), client.Name, t.count, t.limit)
		return button
	case t.online:
		mark = "🟢"
	}
	button.Text = mark + " " + client.Name
	if client.Enabled && t.autoBanned {
		button.Text += i18n.Pick(lang, " · 🔴 超限已封禁", " · 🔴 Banned for IP limit")
	}
	return button
}

func clientDetail(client clientDraft, inbound string, t trafficSnapshot, lang string) string {
	say := func(zh, en string) string { return i18n.Pick(lang, zh, en) }
	state := say("⚪ 离线", "⚪ Offline")
	if !client.Enabled {
		state = say("⛔ 已停用", "⛔ Disabled")
	} else if t.unknown {
		state = say("🟠 在线状态暂不可用", "🟠 Online status unavailable")
	} else if t.online {
		state = say("🟢 在线", "🟢 Online")
	}
	quota := say("不限", "unlimited")
	if client.QuotaGB > 0 {
		quota = humanBytes(quotaBytes(client.QuotaGB))
	}
	expiry := say("永不过期", "never expires")
	if client.ExpiresAt != nil {
		at := time.UnixMilli(*client.ExpiresAt)
		days := int(time.Until(at).Hours()/24 + .999)
		if days > 0 {
			expiry = fmt.Sprintf(say("%s（%d 天后）", "%s (%d days left)"), at.Format("2006-01-02 15:04"), days)
		} else {
			expiry = at.Format("2006-01-02 15:04") + say("（已到期）", " (expired)")
		}
	}
	last := say("从未", "never")
	if !t.lastOnline.IsZero() {
		last = t.lastOnline.Local().Format("2006-01-02 15:04")
	}
	return strings.Join([]string{
		"👤 <b>" + html.EscapeString(client.Name) + "</b>", say("📍 入站：", "📍 Inbound: ") + html.EscapeString(inbound), say("🌐 状态：", "🌐 Status: ") + state,
		fmt.Sprintf(say("📊 流量：<code>%s / %s</code>", "📊 Traffic: <code>%s / %s</code>"), humanBytes(t.up+t.down), quota),
		fmt.Sprintf(say("🔼 上传：%s · 🔽 下载：%s", "🔼 Upload: %s · 🔽 Download: %s"), humanBytes(t.up), humanBytes(t.down)),
		say("📅 到期：", "📅 Expiry: ") + expiry, say("🔙 最近上线：", "🔙 Last online: ") + last, t.text(lang),
	}, "\n")
}

func clientButtons(client clientDraft, lang string) [][]tgButton {
	say := func(zh, en string) string { return i18n.Pick(lang, zh, en) }
	toggle := say("⛔ 停用", "⛔ Disable")
	if !client.Enabled {
		toggle = say("✅ 启用", "✅ Enable")
	}
	return [][]tgButton{{{Text: toggle, Data: "ct:" + client.ID}, {Text: say("🔗 节点链接", "🔗 Node link"), Data: "cn:" + client.ID}}, {{Text: say("👤 客户端列表", "👤 Clients"), Data: "cl:0"}, {Text: say("🏠 返回菜单", "🏠 Menu"), Data: "m"}}}
}

// appliedText：保存会生成新的Xray进程，现有连接（包括经本机节点的Telegram）短暂断开后重连。
func appliedText(result savedDocument, lang string) string {
	text := i18n.Pick(lang, "✅ 已保存并生效（Xray 已重启，现有连接会短暂断开后自动重连）", "✅ Saved and applied (Xray restarted; existing connections drop briefly and reconnect)")
	if !result.Applied {
		text = i18n.Pick(lang, "⚠️ 已保存，但未生效：", "⚠️ Saved, but not applied: ") + html.EscapeString(i18n.Translate(result.ApplyError, lang))
	}
	if result.Firewall != "" {
		text += i18n.Pick(lang, "\n🧱 防火墙：", "\n🧱 Firewall: ") + html.EscapeString(i18n.Translate(result.Firewall, lang))
	}
	return text
}

// botSaveWorkspace与网页保存入站相同：校验、保存（含订阅失效处理）、预检并应用、同步防火墙；持有rt.mu。
func (rt *Runtime) botSaveWorkspace(ctx context.Context, mutate func(*workspaceDraft) error) (savedDocument, error) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	old, err := rt.state.ReadDocument(ctx, "workspace")
	if err != nil {
		return savedDocument{}, err
	}
	draft := workspaceDraft{Inbounds: []inboundDraft{}, Clients: []clientDraft{}}
	if string(old.Data) != "null" && len(old.Data) > 0 && json.Unmarshal(old.Data, &draft) != nil {
		return savedDocument{}, i18n.New("入站草稿损坏", "Inbound draft is corrupted")
	}
	if err := mutate(&draft); err != nil {
		return savedDocument{}, err
	}
	data, err := json.Marshal(draft)
	if err != nil {
		return savedDocument{}, err
	}
	if err := validateWorkspaceDraft(data, old.Data); err != nil {
		return savedDocument{}, err
	}
	doc, err := saveSubscriptionWorkspace(ctx, rt.state, old, data)
	if err != nil {
		return savedDocument{}, err
	}
	result := rt.saved(ctx, doc)
	firewall, fwErr := saveFirewallReport(ctx, rt.state, old.Data, doc.Data, doc.Revision)
	result.Firewall = firewall.Message
	if fwErr != nil {
		result.Firewall += i18n.T(" 防火墙状态记录失败，请重新核对。", " Failed to record firewall status; check again.")
	}
	return result, nil
}

func randomText(n int) string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	out := make([]byte, n)
	for i := range out {
		index, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		out[i] = alphabet[index.Int64()]
	}
	return string(out)
}

func randomUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6], b[8] = (b[6]&15)|64, (b[8]&63)|128
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// botQuickCreate与网页“一键创建”相同：随机空闲端口（HY2另配端口跳跃范围），分享主机优先面板证书域名，
// 名称为“类型-日期”，同名加(1)、(2)…；TLS类复用面板证书。
func (rt *Runtime) botQuickCreate(ctx context.Context, preset, lang string) (string, string, savedDocument, error) {
	label := presetLabel(preset)
	if label == "" {
		return "", "", savedDocument{}, i18n.New("入站预设无效", "Invalid inbound preset")
	}
	tls := preset == "hy2" || preset == "xhttp-tls"
	domain := ""
	if rt.panelTLS != nil {
		for _, name := range rt.panelTLS.names {
			if !strings.Contains(name, "*") {
				domain = name
				break
			}
		}
	}
	if tls && domain == "" {
		return "", "", savedDocument{}, i18n.New("Hysteria2 和 XHTTP TLS 需要面板证书，请先在“面板设置”配置证书", "Hysteria2 and XHTTP TLS need the panel certificate; configure it in Panel settings first")
	}
	info := rt.public.get()
	shareHost := domain
	for _, address := range []*publicAddress{info.IPv4, info.IPv6} {
		if address != nil {
			if shareHost == "" {
				shareHost = address.IP
			}
		}
	}
	if shareHost == "" {
		return "", "", savedDocument{}, i18n.New("面板没有证书域名，也未查询到服务器公网 IP", "There is no certificate domain and the public IP is unknown")
	}
	var name, clientID string
	result, err := rt.botSaveWorkspace(ctx, func(draft *workspaceDraft) error {
		used, names := map[int]bool{}, map[string]bool{}
		for _, in := range draft.Inbounds {
			used[in.Port], names[in.Name] = true, true
			if start, end, ok := config.ParsePortRange(in.PortHopping); ok {
				for port := start; port <= end; port++ {
					used[port] = true
				}
			}
		}
		port, ok := freePort(used, preset == "hy2", func() int { return quickPortMin + mathrand.IntN(quickPortMax-quickPortMin+1) })
		if !ok {
			return i18n.New("暂时找不到空闲端口，请稍后重试", "No free port found right now; retry later")
		}
		hop := ""
		if preset == "hy2" {
			used[port] = true
			if hop, ok = freeHopRange(used, func() int { return hopRangeMin + mathrand.IntN(hopRangeMax-hopRangeSize+2-hopRangeMin) }); !ok {
				return i18n.New("暂时找不到空闲的端口跳跃范围，请稍后重试", "No free port hopping range found right now; retry later")
			}
		}
		base := fmt.Sprintf("%s-%s", label, time.Now().Format("2006.01.02"))
		name = base
		for n := 1; names[name]; n++ {
			name = fmt.Sprintf("%s(%d)", base, n)
		}
		clientName := randomText(6)
		for slices.ContainsFunc(draft.Clients, func(c clientDraft) bool { return c.Name == clientName }) {
			clientName = randomText(6)
		}
		id := randomUUID()
		clientID = id + "-client"
		connection := &connectionDraft{Path: "/", Mode: "auto", UsePanelCertificate: tls}
		if !tls {
			connection.Target, connection.ServerName = "www.amd.com:443", "www.amd.com"
		}
		in := inboundDraft{ID: id, Name: name, Preset: preset, Port: port, Listen: "0.0.0.0", ShareHost: shareHost, PortHopping: hop, Enabled: true, Connection: connection}
		in.Sniffing.Enabled, in.Sniffing.HTTP, in.Sniffing.TLS, in.Sniffing.QUIC, in.Sniffing.RouteOnly = true, true, true, true, true
		draft.Inbounds = append(draft.Inbounds, in)
		draft.Clients = append(draft.Clients, clientDraft{ID: clientID, InboundID: id, Name: clientName, Enabled: true, Subscription: true})
		return nil
	})
	return name, clientID, result, err
}
