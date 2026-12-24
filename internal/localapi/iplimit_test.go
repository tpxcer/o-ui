package localapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseOnlineIPs(t *testing.T) {
	got, err := parseOnlineIPs([]byte(`{"users":[{"email":"client-a","ips":[{"ip":"203.0.113.7","lastSeen":"1700000000"},{"ip":"[2001:db8::1]","last_seen":1700000010},{"ip":"198.51.100.2"},{"ip":"198.51.100.3","lastSeen":null,"last_seen":"1700000020000"},{"ip":"198.51.100.4","lastSeen":"999999999999999999"},{"ip":"not-an-ip","lastSeen":"1"}]},{"email":"","ips":[{"ip":"203.0.113.9"}]}]}`))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][]onlineIP{"client-a": {
		{IP: "203.0.113.7", LastSeen: time.Unix(1700000000, 0)},
		{IP: "2001:db8::1", LastSeen: time.Unix(1700000010, 0)},
		{IP: "198.51.100.2"},
		{IP: "198.51.100.3", LastSeen: time.Unix(1700000020, 0)},
		{IP: "198.51.100.4"},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	if _, err := parseOnlineIPs([]byte("not json")); err == nil {
		t.Fatal("corrupted JSON must return error so callers do not mistake it for zero online IPs")
	}
	if _, err := parseOnlineIPs([]byte("")); err == nil {
		t.Fatal("empty stdout must return error")
	}
	if _, err := parseOnlineIPs([]byte("null")); err == nil {
		t.Fatal("null JSON must return error")
	}
	if _, err := parseOnlineIPs([]byte(`{"error":"stats service unavailable"}`)); err == nil {
		t.Fatal("error JSON object must return error")
	}
	if _, err := parseOnlineIPs([]byte(`{"unexpected":[]}`)); err == nil {
		t.Fatal("JSON object without users must return error")
	}
	empty, err := parseOnlineIPs([]byte("{}"))
	if err != nil || len(empty) != 0 {
		t.Fatal("valid empty object should yield zero online IPs without error", empty, err)
	}
}

func TestDecideIPLimit(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	at := func(ago time.Duration) time.Time { return now.Add(-ago) }
	first := map[string]time.Time{"a": at(time.Hour), "b": at(time.Minute), "c": at(time.Second)}
	for _, c := range []struct {
		name       string
		limit      int
		online     []onlineIP
		skip       map[string]bool
		keep, bans []string
	}{
		{"under limit", 2, []onlineIP{{"a", now}, {"b", now}}, nil, []string{"b", "a"}, nil},
		{"newest wins, earliest banned", 1, []onlineIP{{"a", now}, {"b", now}}, nil, []string{"b"}, []string{"a"}},
		{"keep two newest, ban earliest", 2, []onlineIP{{"a", now}, {"b", now}, {"c", now}}, nil, []string{"c", "b"}, []string{"a"}},
		{"already banned does not count", 1, []onlineIP{{"a", now}, {"b", now}, {"c", now}}, map[string]bool{"c": true}, []string{"b"}, []string{"a"}},
		{"same tick breaks tie by newer LastSeen", 1, []onlineIP{{"x", at(5 * time.Second)}, {"y", now}}, nil, []string{"y"}, []string{"x"}},
		{"ties by IP", 1, []onlineIP{{"y", now}, {"x", now}}, nil, []string{"x"}, []string{"y"}},
	} {
		keep, bans := decideIPLimit(c.limit, c.online, first, c.skip)
		if !reflect.DeepEqual(keep, c.keep) || !reflect.DeepEqual(bans, c.bans) {
			t.Fatalf("%s: keep %v ban %v", c.name, keep, bans)
		}
	}
}

func TestIPLimitNoticeUsesObservedCountOnPartialBan(t *testing.T) {
	t.Setenv("O_UI_DEFAULT_LANG", "zh")
	calls := botFixture(t)
	state, rt, _, _ := subscriptionFixture(t)
	saveBotSettings(t, rt)
	setImmediateIPLimit(t, rt)
	ctx := context.Background()
	doc, err := state.ReadDocument(ctx, "workspace")
	if err != nil {
		t.Fatal(err)
	}
	data := strings.Replace(string(doc.Data), `"ipLimit":0`, `"ipLimit":1`, 1)
	if _, err := state.SaveDocument(ctx, "workspace", doc.Revision, json.RawMessage(data)); err != nil {
		t.Fatal(err)
	}
	previousBan, previousSample := runIPBan, sampleOnlineIPs
	t.Cleanup(func() { runIPBan, sampleOnlineIPs = previousBan, previousSample })
	now := time.Now()
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) {
		return map[string][]onlineIP{"client-client-one": {
			{"192.0.2.1", now.Add(-time.Minute)}, {"192.0.2.2", now.Add(-time.Second)}, {"192.0.2.3", now},
		}}, nil
	}
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		if args[0] == "ban" && args[1] == "192.0.2.2" {
			return "", errIPLimitHelper
		}
		return "ok", nil
	}
	rt.ipLimitTick(ctx, now)
	deadline := time.Now().Add(3 * time.Second)
	for len(calls()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	text, _ := lastReply(t, calls())
	if !strings.Contains(text, "🔴 <b>3 / 1 在线 IP · 超限</b>") || !strings.Contains(text, "已封禁 1 分钟：192.0.2.1") || strings.Contains(text, "192.0.2.2") {
		t.Fatal("应保留决策时在线数，封禁列表只显示成功执行的地址", text)
	}
}

func TestIPLimitTickBansUnbansAndRebuilds(t *testing.T) {
	s, rt, handler, cookie := subscriptionFixture(t)
	setImmediateIPLimit(t, rt)
	ctx := context.Background()
	var mu sync.Mutex
	calls, helperMissing, sampleErr := []string{}, false, false
	online := map[string][]onlineIP{}
	previousBan, previousSample := runIPBan, sampleOnlineIPs
	t.Cleanup(func() { runIPBan, sampleOnlineIPs = previousBan, previousSample })
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if helperMissing {
			return "", errIPLimitHelper
		}
		calls = append(calls, strings.Join(args, " "))
		return "ok", nil
	}
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) {
		if sampleErr {
			return nil, errors.New("xray stats unavailable")
		}
		copied := map[string][]onlineIP{}
		for k, v := range online {
			copied[k] = append([]onlineIP(nil), v...)
		}
		return copied, nil
	}
	take := func() []string { mu.Lock(); defer mu.Unlock(); out := calls; calls = nil; return out }
	setLimit := func(limit string) {
		doc, _ := s.ReadDocument(ctx, "workspace")
		data := strings.Replace(strings.Replace(string(doc.Data), `"ipLimit":0`, `"ipLimit":`+limit, 1), `"ipLimit":1`, `"ipLimit":`+limit, 1)
		if _, err := s.SaveDocument(ctx, "workspace", doc.Revision, json.RawMessage(data)); err != nil {
			t.Fatal(err)
		}
	}
	record := func() ipLimitRecord { r, _, _ := readIPLimit(ctx, s); return r }
	setLimit("1")
	t0 := time.Now().Truncate(time.Second)
	online["client-client-one"] = []onlineIP{{"203.0.113.1", t0}}
	rt.ipLimitTick(ctx, t0)
	if got := take(); !reflect.DeepEqual(got, []string{"flush"}) {
		t.Fatal("first tick should only flush the chain", got)
	}
	t1 := t0.Add(10 * time.Second)
	online["client-client-one"] = []onlineIP{{"203.0.113.2", t1}, {"203.0.113.1", t0}}
	rt.ipLimitTick(ctx, t1)
	if got := take(); !reflect.DeepEqual(got, []string{"ban 203.0.113.1 18443 tcp"}) {
		t.Fatal("earliest connected IP should be banned while newest IP is kept", got)
	}
	if bans := record().Bans; len(bans) != 1 || bans[0].IP != "203.0.113.1" || !bans[0].Until.Equal(t1.Add(time.Minute)) {
		t.Fatal("ban record", bans)
	}
	rt.ipLimitTick(ctx, t1.Add(10*time.Second))
	if got := take(); len(got) != 0 {
		t.Fatal("an already banned IP must not be banned again while new IP stays online", got)
	}
	// 面板重启：先清空本链，再按记录重建未到期的封禁（新IP仍在线时保持封禁）。
	rt.iplimit = newIPLimiter()
	rt.ipLimitTick(ctx, t1.Add(20*time.Second))
	if got := take(); !reflect.DeepEqual(got, []string{"flush", "ban 203.0.113.1 18443 tcp"}) {
		t.Fatal("restart should rebuild bans", got)
	}
	// 页面查询与手动解封：只取消封禁，仍超限时按正常规则再次封禁最早连接的IP。
	call := func(method, path, body string, want int) map[string]any {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host, r.RemoteAddr = "127.0.0.1:5180", "127.0.0.1:1234"
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "http://127.0.0.1:5180")
		r.AddCookie(cookie)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		var result map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &result)
		return result
	}
	view := call("GET", "/api/runtime/iplimit", "", 200)
	client := view["clients"].(map[string]any)["client-one"].(map[string]any)
	if len(client["online"].([]any)) != 2 || len(client["banned"].([]any)) != 1 {
		t.Fatal("view", view)
	}
	unban := func(ip string, want int) {
		doc, _ := s.ReadDocument(ctx, "workspace")
		_, revision, _ := readIPLimit(ctx, s)
		body, _ := json.Marshal(ipBanRequest{ClientID: "client-one", IP: ip, Confirm: true, Revision: revision, WorkspaceRevision: doc.Revision})
		call("POST", "/api/runtime/iplimit/unban", string(body), want)
	}
	unban("203.0.113.9", 404)
	unban("203.0.113.1", 200)
	if got := take(); !reflect.DeepEqual(got, []string{"unban 203.0.113.1 18443 tcp"}) {
		t.Fatal("manual unban", got)
	}
	legacy, legacyRevision, _ := readIPLimit(ctx, s)
	legacy.Exempt = []ipBan{{ClientID: "client-one", IP: "203.0.113.1", Port: 18443, Protocol: "tcp", Until: time.Now().Add(30 * time.Minute)}}
	legacyData, _ := json.Marshal(legacy)
	if _, err := s.SaveDocument(ctx, ipLimitDocument, legacyRevision, legacyData); err != nil {
		t.Fatal(err)
	}
	view = call("GET", "/api/runtime/iplimit", "", 200)
	if len(view["clients"].(map[string]any)["client-one"].(map[string]any)["exempt"].([]any)) != 0 {
		t.Fatal("legacy exemption must not be advertised", view)
	}
	rt.ipLimitTick(ctx, t1.Add(30*time.Second))
	if got := take(); !reflect.DeepEqual(got, []string{"ban 203.0.113.1 18443 tcp"}) || len(record().Exempt) != 0 {
		t.Fatal("unban must restore normal limit enforcement without exemptions", got, record())
	}
	// 核心采样暂时失败时，不能误判为新IP离线而提前解封。
	sampleErr = true
	rt.ipLimitTick(ctx, t1.Add(40*time.Second))
	sampleErr = false
	if view := call("GET", "/api/runtime/iplimit", "", 200); view["sampleState"] != "failed" || view["sampledAt"] == nil {
		t.Fatal("failed sampling must keep the last successful timestamp and report failure")
	}
	if got := take(); len(got) != 0 || len(record().Bans) != 1 {
		t.Fatal("transient sampling failure must not lift active auto-ban", got, record().Bans)
	}
	// 新IP离线后，未到期也自动提前解除封禁。
	delete(online, "client-client-one")
	rt.ipLimitTick(ctx, t1.Add(50*time.Second))
	if view := call("GET", "/api/runtime/iplimit", "", 200); view["sampleState"] != "ready" || len(view["clients"].(map[string]any)) != 0 {
		t.Fatal("an empty successful sample must clear the failure")
	}
	if got := take(); !reflect.DeepEqual(got, []string{"unban 203.0.113.1 18443 tcp"}) || len(record().Bans) != 0 {
		t.Fatal("new IP going offline should automatically lift the automatic ban", got, record().Bans)
	}
	// 旧IP解封后重新连接，再有更新的IP接入：旧IP被封，新IP持续在线满10分钟后到期自动解封。
	t2 := t1.Add(2 * time.Minute)
	online["client-client-one"] = []onlineIP{{"203.0.113.1", t2}}
	rt.ipLimitTick(ctx, t2)
	take()
	t3 := t2.Add(10 * time.Second)
	online["client-client-one"] = []onlineIP{{"203.0.113.1", t2}, {"203.0.113.3", t3}}
	rt.ipLimitTick(ctx, t3)
	if got := take(); !reflect.DeepEqual(got, []string{"ban 203.0.113.1 18443 tcp"}) {
		t.Fatal("newest IP should keep slot and ban older IP", got)
	}
	online["client-client-one"] = []onlineIP{{"203.0.113.3", t3.Add(11 * time.Minute)}}
	rt.ipLimitTick(ctx, t3.Add(11*time.Minute))
	if got := take(); !reflect.DeepEqual(got, []string{"unban 203.0.113.1 18443 tcp"}) || len(record().Bans) != 0 {
		t.Fatal("expiry", got)
	}
	// 取消上限后，已有自动封禁立即解除。
	online["client-client-one"] = []onlineIP{{"203.0.113.3", t3}, {"203.0.113.4", t3.Add(time.Minute)}}
	rt.ipLimitTick(ctx, t3.Add(12*time.Minute))
	if got := take(); !reflect.DeepEqual(got, []string{"ban 203.0.113.3 18443 tcp"}) {
		t.Fatal("older IP should be banned", got)
	}
	setLimit("0")
	rt.ipLimitTick(ctx, t3.Add(13*time.Minute))
	if got := take(); !reflect.DeepEqual(got, []string{"unban 203.0.113.3 18443 tcp"}) || len(record().Bans) != 0 {
		t.Fatal("removing the limit should unban", got)
	}
	// 没有防火墙助手时只提示，不记录假封禁。
	setLimit("1")
	helperMissing = true
	rt.ipLimitTick(ctx, t3.Add(14*time.Minute))
	if len(record().Bans) != 0 || !strings.Contains(rt.iplimit.issue, "防火墙助手") {
		t.Fatal("missing helper", record(), rt.iplimit.issue)
	}
}

// 所有防火墙动作由内存规则表接管，不触碰宿主机规则。
func TestManualIPBansSharedScopeDurationAndFailures(t *testing.T) {
	s, rt, handler, cookie := subscriptionFixture(t)
	ctx := context.Background()
	previousBan, previousSample := runIPBan, sampleOnlineIPs
	t.Cleanup(func() { runIPBan, sampleOnlineIPs = previousBan, previousSample })
	rules := map[string]bool{}
	fail := false
	calls := 0
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		calls++
		if fail {
			return "test-only failure", errors.New("fake failure")
		}
		if args[0] == "flush" {
			clear(rules)
			return "ok", nil
		}
		key := strings.Join(args[1:], " ")
		if args[0] == "ban" {
			rules[key] = true
		} else {
			delete(rules, key)
		}
		return "ok", nil
	}
	online := map[string][]onlineIP{"client-client-one": {{IP: "203.0.113.7", LastSeen: time.Now()}, {IP: "2001:db8::7", LastSeen: time.Now()}}}
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) { return online, nil }
	doc, _ := s.ReadDocument(ctx, "workspace")
	var draft workspaceDraft
	_ = json.Unmarshal(doc.Data, &draft)
	draft.Clients[0].IPLimit = 0
	sibling := draft.Clients[0]
	sibling.ID = "shared-client"
	draft.Clients = append(draft.Clients, sibling)
	otherIn := draft.Inbounds[0]
	otherIn.ID = "other-in"
	otherIn.Port = 19443
	draft.Inbounds = append(draft.Inbounds, otherIn)
	other := sibling
	other.ID = "other-client"
	other.InboundID = otherIn.ID
	draft.Clients = append(draft.Clients, other)
	data, _ := json.Marshal(draft)
	_, err := s.SaveDocument(ctx, "workspace", doc.Revision, data)
	if err != nil {
		t.Fatal(err)
	}
	rt.ipLimitTick(ctx, time.Now())
	request := func(id, ip string, minutes int) ipBanRequest {
		doc, _ := s.ReadDocument(ctx, "workspace")
		_, revision, _ := readIPLimit(ctx, s)
		return ipBanRequest{ClientID: id, IP: ip, Minutes: minutes, Confirm: true, Revision: revision, WorkspaceRevision: doc.Revision}
	}
	call := func(action string, req ipBanRequest, want int, authenticated bool) map[string]json.RawMessage {
		body, _ := json.Marshal(req)
		r := httptest.NewRequest("POST", "/api/runtime/iplimit/"+action, strings.NewReader(string(body)))
		r.Host, r.RemoteAddr = "127.0.0.1:5180", "127.0.0.1:1234"
		r.Header.Set("Origin", "http://127.0.0.1:5180")
		r.Header.Set("Content-Type", "application/json")
		if authenticated {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: got %d want %d: %s", action, w.Code, want, w.Body.String())
		}
		var result map[string]json.RawMessage
		_ = json.Unmarshal(w.Body.Bytes(), &result)
		return result
	}
	req := request("client-one", "203.0.113.7", 60)
	before := calls
	call("ban", req, 401, false)
	invalid := req
	invalid.Confirm = false
	call("ban", invalid, 400, true)
	invalid = req
	invalid.Minutes = -1
	call("ban", invalid, 400, true)
	invalid = req
	invalid.IP = "203.0.113.7;id"
	call("ban", invalid, 400, true)
	invalid = req
	invalid.IP = "203.0.113.99"
	call("ban", invalid, 422, true)
	invalid = req
	invalid.WorkspaceRevision--
	call("ban", invalid, 409, true)
	if calls != before {
		t.Fatal("rejected requests touched firewall")
	}
	result := call("ban", req, 200, true)
	var clients map[string]ipLimitClientView
	_ = json.Unmarshal(result["clients"], &clients)
	if len(clients["shared-client"].Banned) != 1 || len(clients["other-client"].Banned) != 0 {
		t.Fatal("shared port scope", clients)
	}
	rec, _, _ := readIPLimit(ctx, s)
	if len(rec.Bans) != 1 || !rec.Bans[0].Manual || rec.Bans[0].Permanent || time.Until(rec.Bans[0].Until) < 59*time.Minute || !rules["203.0.113.7 18443 tcp"] {
		t.Fatal("timed manual ban with no limit", rec, rules)
	}
	call("ban", req, 409, true) // 同一确认不能重复提交覆盖时长。
	call("ban", request("shared-client", "203.0.113.7", 0), 200, true)
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 1 || !rec.Bans[0].Permanent {
		t.Fatal("duration replacement", rec)
	}
	rt.iplimit = newIPLimiter()
	rt.ipLimitTick(ctx, time.Now().Add(8*24*time.Hour))
	if !rules["203.0.113.7 18443 tcp"] {
		t.Fatal("permanent ban lost after restart")
	}
	call("unban", request("client-one", "203.0.113.7", 0), 200, true)
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 0 || len(rec.Exempt) != 0 || len(rules) != 0 {
		t.Fatal("shared unban restores normal status", rec, rules)
	}
	// 重新封禁；其他端口不受影响。
	call("ban", request("client-one", "203.0.113.7", 10), 200, true)
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Exempt) != 0 {
		t.Fatal("manual ban left exemption")
	}
	fail = true
	call("unban", request("client-one", "203.0.113.7", 0), 502, true)
	rt.ipLimitTick(ctx, time.Now().Add(11*time.Minute))
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 1 || rt.iplimit.issue == "" || !rules["203.0.113.7 18443 tcp"] {
		t.Fatal("failed expiry forgotten", rec)
	}
	fail = false
	rt.ipLimitTick(ctx, time.Now().Add(11*time.Minute+10*time.Second))
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 0 || len(rules) != 0 {
		t.Fatal("expiry retry", rec, rules)
	}
	fail = true
	call("ban", request("client-one", "2001:db8::7", 30), 502, true)
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 0 {
		t.Fatal("failed ban recorded as successful")
	}
	fail = false
	call("ban", request("client-one", "2001:db8::7", 30), 200, true)
	if !rules["2001:db8::7 18443 tcp"] {
		t.Fatal("IPv6 ban missing")
	}
	// 修改入站端口后，旧端口封禁被撤销，不能移到新端口。
	doc, _ = s.ReadDocument(ctx, "workspace")
	_ = json.Unmarshal(doc.Data, &draft)
	draft.Inbounds[0].Port = 20443
	data, _ = json.Marshal(draft)
	_, err = s.SaveDocument(ctx, "workspace", doc.Revision, data)
	if err != nil {
		t.Fatal(err)
	}
	rt.ipLimitTick(ctx, time.Now())
	if len(rules) != 0 {
		t.Fatal("stale endpoint retained", rules)
	}
}

func TestManualIPBanSaveFailureRestoresRule(t *testing.T) {
	s, rt, _, _ := subscriptionFixture(t)
	previous := runIPBan
	t.Cleanup(func() { runIPBan = previous })
	rt.iplimit.sampledAt = time.Now()
	rt.iplimit.online["client-one"] = []onlineIP{{IP: "203.0.113.7", LastSeen: time.Now()}}
	doc, _ := s.ReadDocument(context.Background(), "workspace")
	calls := []string{}
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		calls = append(calls, strings.Join(args, " "))
		if args[0] == "ban" {
			_ = s.Close()
		}
		return "ok", nil
	}
	code, err := rt.changeIPBan(context.Background(), "ban", ipBanRequest{ClientID: "client-one", IP: "203.0.113.7", Minutes: 10, Confirm: true, WorkspaceRevision: doc.Revision})
	if code != 500 || err == nil || !strings.Contains(err.Error(), "已恢复原规则") || !reflect.DeepEqual(calls, []string{"ban 203.0.113.7 18443 tcp", "unban 203.0.113.7 18443 tcp"}) {
		t.Fatal(code, err, calls)
	}
	// 单条命令失败（例如 iptables 删除后后续 nft 清理失败）时，也会尽力按原状态恢复该失败条目。
	s2, rt2, _, _ := subscriptionFixture(t)
	rt2.iplimit.sampledAt = time.Now()
	rt2.iplimit.online["client-one"] = []onlineIP{{IP: "203.0.113.7", LastSeen: time.Now()}}
	doc2, _ := s2.ReadDocument(context.Background(), "workspace")
	calls2 := []string{}
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		calls2 = append(calls2, strings.Join(args, " "))
		if args[0] == "ban" {
			return "partial failure", errors.New("nft cleanup failed")
		}
		return "ok", nil
	}
	code2, err2 := rt2.changeIPBan(context.Background(), "ban", ipBanRequest{ClientID: "client-one", IP: "203.0.113.7", Minutes: 10, Confirm: true, WorkspaceRevision: doc2.Revision})
	if code2 != 502 || err2 == nil || !reflect.DeepEqual(calls2, []string{"ban 203.0.113.7 18443 tcp", "unban 203.0.113.7 18443 tcp"}) {
		t.Fatal("failed single rule should attempt restore", code2, err2, calls2)
	}
}

func TestAutoBanRollbackDedupeManualPreservationAndNonBlockingView(t *testing.T) {
	s, rt, handler, cookie := subscriptionFixture(t)
	setImmediateIPLimit(t, rt)
	ctx := context.Background()
	previousBan, previousSample := runIPBan, sampleOnlineIPs
	t.Cleanup(func() { runIPBan, sampleOnlineIPs = previousBan, previousSample })

	// 1. 多入站客户端：已有单端口手动封禁、已过期的旧手动记录及有效自动记录并存时，
	// 去重必须优先保留仍有效的记录（过期手动记录不能吞掉有效自动记录），超限只补齐缺失端口；
	// 当新IP离线时，自动封禁提前解除，有效手动封禁继续保留。
	doc, _ := s.ReadDocument(ctx, "workspace")
	var draft workspaceDraft
	_ = json.Unmarshal(doc.Data, &draft)
	second := draft.Inbounds[0]
	second.ID = "in-two"
	second.Preset = "hy2"
	second.Port = 18444
	draft.Inbounds = append(draft.Inbounds, second)
	draft.Clients[0].InboundIDs = []string{draft.Inbounds[0].ID, "in-two"}
	draft.Clients[0].IPLimit = 2
	wsData, _ := json.Marshal(draft)
	_, _ = s.SaveDocument(ctx, "workspace", doc.Revision, wsData)

	t0 := time.Now().Truncate(time.Second)
	dedupedCheck, _ := dedupeIPBans([]ipBan{
		{ClientID: "client-one", IP: "198.51.100.8", Port: 18443, Protocol: "tcp", Until: t0.Add(-time.Minute), Manual: true},
		{ClientID: "client-one", IP: "198.51.100.8", Port: 18443, Protocol: "tcp", Until: t0.Add(8 * time.Minute), Manual: false},
	}, t0)
	if len(dedupedCheck) != 1 || dedupedCheck[0].Manual || !dedupedCheck[0].active(t0) {
		t.Fatalf("expired manual ban must not swallow active automatic ban: %+v", dedupedCheck)
	}
	seed := ipLimitRecord{Bans: []ipBan{
		{ClientID: "client-one", IP: "203.0.113.1", Port: 18443, Protocol: "tcp", Until: t0.Add(time.Hour), Manual: true},
		{ClientID: "client-one", IP: "203.0.113.1", Port: 18443, Protocol: "tcp", Until: t0.Add(5 * time.Minute)},
	}}
	seedData, _ := json.Marshal(seed)
	if _, err := s.SaveDocument(ctx, ipLimitDocument, 0, seedData); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	rules := map[string]bool{}
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if args[0] == "flush" {
			clear(rules)
			return "ok", nil
		}
		key := strings.Join(args[1:], " ")
		if args[0] == "ban" {
			rules[key] = true
		} else {
			delete(rules, key)
		}
		return "ok", nil
	}
	currentOnline := map[string][]onlineIP{
		"client-client-one": {
			{IP: "203.0.113.1", LastSeen: t0},
			{IP: "203.0.113.2", LastSeen: t0.Add(2 * time.Second)},
			{IP: "203.0.113.3", LastSeen: t0.Add(4 * time.Second)},
		},
	}
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) {
		mu.Lock()
		defer mu.Unlock()
		copied := map[string][]onlineIP{}
		for k, v := range currentOnline {
			copied[k] = append([]onlineIP(nil), v...)
		}
		return copied, nil
	}
	rt.ipLimitTick(ctx, t0.Add(10*time.Second))
	rec, _, _ := readIPLimit(ctx, s)
	if len(rec.Bans) != 2 {
		t.Fatalf("expected deduplicated 2 endpoint records for 203.0.113.1, got %+v", rec.Bans)
	}
	var tcpManual, udpAuto bool
	for _, b := range rec.Bans {
		if b.Port == 18443 && b.Manual && b.Until.Equal(t0.Add(time.Hour)) {
			tcpManual = true
		}
		if b.Port == 18444 && !b.Manual {
			udpAuto = true
		}
	}
	if !tcpManual || !udpAuto {
		t.Fatalf("manual ban must be preserved and missing UDP endpoint filled: %+v", rec.Bans)
	}
	// 新IP 203.0.113.3 离线后（仅剩 203.0.113.2，1 < 上限2），自动封禁的 18444/udp 立即解除，手动封禁的 18443/tcp 保留。
	mu.Lock()
	currentOnline["client-client-one"] = []onlineIP{{IP: "203.0.113.2", LastSeen: t0.Add(20 * time.Second)}}
	mu.Unlock()
	rt.ipLimitTick(ctx, t0.Add(20*time.Second))
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 1 || !rec.Bans[0].Manual || rec.Bans[0].Port != 18443 || rules["203.0.113.1 18444 udp"] || !rules["203.0.113.1 18443 tcp"] {
		t.Fatalf("auto-ban should lift while manual ban remains: bans=%+v rules=%+v", rec.Bans, rules)
	}

	// 1b. 旧IP正常离线后短时间内重新连接，应作为最新连接保留，封禁之前已在线的IP；
	// 且自动封禁到期时，若旧IP仅残留封禁前的半开连接（无新连接时间），当轮不立即重封。
	doc, _ = s.ReadDocument(ctx, "workspace")
	_ = json.Unmarshal(doc.Data, &draft)
	draft.Clients[0].InboundIDs = []string{draft.Inbounds[0].ID}
	draft.Clients[0].IPLimit = 1
	wsData, _ = json.Marshal(draft)
	_, _ = s.SaveDocument(ctx, "workspace", doc.Revision, wsData)
	_, revClear, _ := readIPLimit(ctx, s)
	emptyBans, _ := json.Marshal(ipLimitRecord{})
	_, _ = s.SaveDocument(ctx, ipLimitDocument, revClear, emptyBans)
	mu.Lock()
	clear(rules)
	currentOnline["client-client-one"] = []onlineIP{{IP: "203.0.113.50", LastSeen: t0.Add(21 * time.Second)}}
	mu.Unlock()
	rt.ipLimitTick(ctx, t0.Add(21*time.Second)) // .50 上线
	mu.Lock()
	currentOnline["client-client-one"] = nil
	mu.Unlock()
	rt.ipLimitTick(ctx, t0.Add(22*time.Second)) // .50 离线（重置连接代次）
	mu.Lock()
	currentOnline["client-client-one"] = []onlineIP{{IP: "203.0.113.51", LastSeen: t0.Add(23 * time.Second)}}
	mu.Unlock()
	rt.ipLimitTick(ctx, t0.Add(23*time.Second)) // .51 上线
	mu.Lock()
	currentOnline["client-client-one"] = []onlineIP{{IP: "203.0.113.51", LastSeen: t0.Add(23 * time.Second)}, {IP: "203.0.113.50", LastSeen: t0.Add(24 * time.Second)}}
	mu.Unlock()
	rt.ipLimitTick(ctx, t0.Add(24*time.Second)) // .50 1分钟内重连：.50 最新应保留，.51 应被封禁
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 1 || rec.Bans[0].IP != "203.0.113.51" {
		t.Fatalf("reconnected IP must be treated as newest and keep the slot: %+v", rec.Bans)
	}
	// 11分钟后 .51 的封禁到期，假设 .51 仍残留封禁前（23s）的半开连接，到期解封当轮不应立即重封。
	rt.ipLimitTick(ctx, t0.Add(11*time.Minute+25*time.Second))
	rec, _, _ = readIPLimit(ctx, s)
	if len(rec.Bans) != 0 || rules["203.0.113.51 18443 tcp"] {
		t.Fatalf("lingering pre-ban socket must not be immediately re-banned on expiry tick: bans=%+v rules=%+v", rec.Bans, rules)
	}

	// 2. 只读状态查询在慢速核心采样与慢速防火墙子进程期间均不阻塞。
	entered, release := make(chan struct{}), make(chan struct{})
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) {
		close(entered)
		<-release
		return map[string][]onlineIP{"client-client-one": {{IP: "203.0.113.60", LastSeen: t0}, {IP: "203.0.113.61", LastSeen: t0.Add(time.Second)}}}, nil
	}
	fwEntered, fwRelease := make(chan struct{}), make(chan struct{})
	var fwOnce sync.Once
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		if args[0] == "ban" {
			fwOnce.Do(func() {
				close(fwEntered)
				<-fwRelease
			})
		}
		return "ok", nil
	}
	tickDone := make(chan struct{})
	go func() {
		defer close(tickDone)
		rt.ipLimitTick(ctx, t0.Add(12*time.Minute))
	}()
	<-entered
	assertNonBlockingGet := func(stage string) {
		viewDone := make(chan int, 1)
		go func() {
			r := httptest.NewRequest("GET", "/api/runtime/iplimit", nil)
			r.Host, r.RemoteAddr = "127.0.0.1:5180", "127.0.0.1:1234"
			r.AddCookie(cookie)
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			viewDone <- w.Code
		}()
		select {
		case code := <-viewDone:
			if code != 200 {
				t.Fatalf("expected 200 during %s, got %d", stage, code)
			}
		case <-time.After(300 * time.Millisecond):
			t.Fatalf("GET /api/runtime/iplimit blocked during %s", stage)
		}
	}
	assertNonBlockingGet("slow sampleOnlineIPs")
	close(release)
	<-fwEntered
	assertNonBlockingGet("slow firewall helper")
	close(fwRelease)
	<-tickDone
	// 清理 .60 封禁后再测数据库写失败回滚
	_, revClear, _ = readIPLimit(ctx, s)
	_, _ = s.SaveDocument(ctx, ipLimitDocument, revClear, emptyBans)
	doc, _ = s.ReadDocument(ctx, "workspace")
	_ = json.Unmarshal(doc.Data, &draft)
	draft.Clients[0].InboundIDs = []string{draft.Inbounds[0].ID, "in-two"}
	draft.Clients[0].IPLimit = 2
	wsData, _ = json.Marshal(draft)
	_, _ = s.SaveDocument(ctx, "workspace", doc.Revision, wsData)

	// 3. 自动封禁写入数据库失败时，立即回退内核防火墙规则，不留永久幽灵封禁。
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) {
		return map[string][]onlineIP{
			"client-client-one": {
				{IP: "203.0.113.10", LastSeen: t0},
				{IP: "203.0.113.11", LastSeen: t0.Add(2 * time.Second)},
				{IP: "203.0.113.12", LastSeen: t0.Add(4 * time.Second)},
			},
		}, nil
	}
	closedStore := false
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		key := strings.Join(args[1:], " ")
		if args[0] == "ban" {
			rules[key] = true
			if args[1] == "203.0.113.10" && args[3] == "udp" && !closedStore {
				closedStore = true
				_ = s.Close()
			}
		} else if args[0] == "unban" {
			delete(rules, key)
		}
		return "ok", nil
	}
	rt.ipLimitTick(ctx, t0.Add(40*time.Second))
	if rules["203.0.113.10 18443 tcp"] || rules["203.0.113.10 18444 udp"] {
		t.Fatalf("unpersisted auto-ban rules were not rolled back: %+v", rules)
	}
}

func TestIPLimitSnapshotIsolatedByEngineGen(t *testing.T) {
	l := newIPLimiter()
	g1 := engineGen{running: true, file: "/tmp/xray-1.json", wsRev: 5, startedAt: time.Unix(1700000000, 0)}
	g0 := engineGen{}
	g2 := engineGen{running: true, file: "/tmp/xray-1.json", wsRev: 5, startedAt: time.Unix(1700000005, 0)}
	g3 := engineGen{running: true, file: "/tmp/xray-1.json", wsRev: 6, startedAt: time.Unix(1700000000, 0)}
	l.mu.Lock()
	l.online = map[string][]onlineIP{"client-a": {{IP: "203.0.113.7", LastSeen: time.Unix(1700000001, 0)}}}
	l.onlineGen = g1
	now := time.Now()
	l.sampledAt = now
	l.issue = "warn"
	l.mu.Unlock()

	for _, gen := range []engineGen{g0, g2, g3} {
		if snap := l.snapshotFor(gen, now); len(snap.online) != 0 || snap.state != "pending" || !snap.sampledAt.IsZero() || snap.issue != "warn" {
			t.Fatal("must hide online data and timestamp across engine generations")
		}
	}
	if snap := l.snapshotFor(g1, now); snap.state != "ready" || len(snap.online["client-a"]) != 1 || snap.issue != "warn" {
		t.Fatal("a helper warning does not invalidate a successful sample")
	}
	if snap := l.snapshotFor(g1, now.Add(31*time.Second)); snap.state != "stale" || len(snap.online) != 0 {
		t.Fatal("expired sample must not report online users")
	}
}

func TestIPLimitViewExposesAppliedEndpointsOnlyWhenKnown(t *testing.T) {
	now := time.Now().Truncate(time.Second)
	targets := map[string]ipLimitTarget{
		"client-a": {
			Name:      "client-a",
			Limit:     1,
			Endpoints: []ipEndpoint{{Port: 18443, Protocol: "tcp"}},
		},
	}
	payload := buildIPLimitViewPayload(
		ipSample{state: "ready", online: map[string][]onlineIP{"client-a": {{IP: "203.0.113.7", LastSeen: now}}}},
		ipLimitRecord{Bans: []ipBan{{ClientID: "client-a", IP: "203.0.113.7", Port: 18443, Protocol: "tcp", Until: now.Add(time.Minute)}}},
		3,
		2,
		targets,
		true,
		true,
		now,
	)
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		EndpointsKnown bool `json:"endpointsKnown"`
		Clients        map[string]struct {
			Limit     *int                  `json:"limit"`
			Endpoints []ipLimitEndpointView `json:"endpoints"`
		} `json:"clients"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	got := decoded.Clients["client-a"].Endpoints
	if limit := decoded.Clients["client-a"].Limit; limit == nil || *limit != 1 {
		t.Fatal("未返回已应用的 IP 上限")
	}
	if !decoded.EndpointsKnown || len(got) != 1 || got[0].Port != 18443 || got[0].Protocol != "tcp" {
		t.Fatalf("expected endpointsKnown=true and only applied endpoint 18443/tcp, got known=%v endpoints=%+v", decoded.EndpointsKnown, got)
	}

	unknown := buildIPLimitViewPayload(
		ipSample{state: "ready", online: map[string][]onlineIP{"client-a": {{IP: "203.0.113.7", LastSeen: now}}}},
		ipLimitRecord{},
		3,
		2,
		targets,
		false,
		true,
		now,
	)
	rawUnknown, err := json.Marshal(unknown)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawUnknown), `"endpointsKnown":false`) || strings.Contains(string(rawUnknown), `"endpoints"`) || strings.Contains(string(rawUnknown), `"limit"`) {
		t.Fatalf("unknown endpoints must expose endpointsKnown=false and omit endpoints: %s", string(rawUnknown))
	}
}
