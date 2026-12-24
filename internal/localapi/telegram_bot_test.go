package localapi

import (
	"bytes"
	"context"
	"encoding/json"
	"independent-panel/internal/traffic"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type botCall struct {
	method string
	body   map[string]any
}

// botFixture模拟Telegram Bot API：getUpdates依次返回预设批次，其它调用只记录。
func botFixture(t *testing.T, batches ...[]map[string]any) func() []botCall {
	t.Helper()
	var mu sync.Mutex
	calls := []botCall{}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method := strings.TrimPrefix(r.URL.Path, "/bot"+telegramFixtureToken+"/")
		var body map[string]any
		data, _ := io.ReadAll(r.Body)
		if _, params, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err == nil && params["boundary"] != "" {
			form, err := multipart.NewReader(bytes.NewReader(data), params["boundary"]).ReadForm(16 << 20)
			if err != nil {
				t.Error(err)
				return
			}
			body = map[string]any{}
			for key, values := range form.Value {
				body[key] = values[0]
			}
		} else {
			_ = json.Unmarshal(data, &body)
		}
		mu.Lock()
		calls = append(calls, botCall{method, body})
		result := any(true)
		if method == "getUpdates" {
			result = []map[string]any{}
			if len(batches) > 0 {
				result, batches = batches[0], batches[1:]
			} else {
				time.Sleep(20 * time.Millisecond)
			}
		}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": result})
	}))
	t.Cleanup(api.Close)
	previous := telegramAPIBase
	telegramAPIBase = api.URL
	t.Cleanup(func() { telegramAPIBase = previous })
	return func() []botCall { mu.Lock(); defer mu.Unlock(); return append([]botCall(nil), calls...) }
}

func message(id int64, chat int64, text string) map[string]any {
	return map[string]any{"update_id": id, "message": map[string]any{"chat": map[string]any{"id": chat}, "text": text}}
}

func callback(id int64, chat int64, data string) map[string]any {
	return map[string]any{"update_id": id, "callback_query": map[string]any{"id": "cb", "data": data, "message": map[string]any{"chat": map[string]any{"id": chat}}}}
}

func lastReply(t *testing.T, calls []botCall) (string, string) {
	t.Helper()
	for i := len(calls) - 1; i >= 0; i-- {
		if calls[i].method == "sendMessage" {
			keyboard, _ := json.Marshal(calls[i].body["reply_markup"])
			return calls[i].body["text"].(string), string(keyboard)
		}
	}
	t.Fatal("no reply sent")
	return "", ""
}

func saveBotSettings(t *testing.T, rt *Runtime) telegramSettings {
	t.Helper()
	s := telegramSettings{Enabled: true, Token: telegramFixtureToken, ChatIDs: "1001"}
	data, _ := json.Marshal(s)
	if _, err := rt.state.SaveDocument(context.Background(), telegramDocument, 0, data); err != nil {
		t.Fatal(err)
	}
	return s
}

// 只有设置里的管理员Chat能用菜单和操作；/id对任何聊天可用，便于配置。
func TestTelegramBotAdminMenuAndActions(t *testing.T) {
	calls := botFixture(t)
	_, rt, _, _ := subscriptionFixture(t)
	s := saveBotSettings(t, rt)
	ctx := context.Background()
	handle := func(update map[string]any) {
		data, _ := json.Marshal(update)
		var u tgUpdate
		if err := json.Unmarshal(data, &u); err != nil {
			t.Fatal(err)
		}
		rt.handleTelegram(ctx, s, u)
	}

	handle(message(1, 2002, "/id"))
	if text, _ := lastReply(t, calls()); !strings.Contains(text, "2002") {
		t.Fatal("/id should answer any chat", text)
	}
	handle(message(2, 2002, "/start"))
	if text, keyboard := lastReply(t, calls()); !strings.Contains(text, "2002") || keyboard != "null" {
		t.Fatal("non-admin must not get the menu", text, keyboard)
	}
	before := len(calls())
	handle(callback(3, 2002, "ct:client-one"))
	for _, call := range calls()[before:] {
		if call.method == "sendMessage" {
			t.Fatal("non-admin callback must be ignored")
		}
	}

	handle(message(4, 1001, "/start"))
	if last := calls()[len(calls())-1]; last.body["parse_mode"] != "HTML" {
		t.Fatal("bot replies should use HTML formatting", last.body)
	}
	if _, keyboard := lastReply(t, calls()); !strings.Contains(keyboard, `"rk"`) || !strings.Contains(keyboard, `"cl:0"`) || !strings.Contains(keyboard, `"qc"`) {
		t.Fatal("admin menu missing buttons", keyboard)
	}
	handle(callback(5, 1001, "cl:0"))
	if _, keyboard := lastReply(t, calls()); !strings.Contains(keyboard, `"c:client-one"`) {
		t.Fatal("client list should link to the client", keyboard)
	}
	handle(callback(6, 1001, "c:client-one"))
	if text, keyboard := lastReply(t, calls()); !strings.Contains(text, "client") || !strings.Contains(keyboard, `"ct:client-one"`) {
		t.Fatal("client detail missing", text, keyboard)
	}
	handle(callback(7, 1001, "ct:client-one"))
	doc, _ := rt.state.ReadDocument(ctx, "workspace")
	var draft workspaceDraft
	_ = json.Unmarshal(doc.Data, &draft)
	if draft.Clients[0].Enabled {
		t.Fatal("toggle should disable the client and save the workspace")
	}
	for _, action := range []string{"rk", "on", "ds", "ib", "st"} {
		handle(callback(8, 1001, action))
		if text, _ := lastReply(t, calls()); text == "" {
			t.Fatal("empty reply for", action)
		}
	}
	answered := 0
	for _, call := range calls() {
		if call.method == "answerCallbackQuery" {
			answered++
		}
	}
	if answered < 8 {
		t.Fatal("callbacks should be answered", answered)
	}
}

// 启动时跳过积压的旧消息（不重放旧操作），之后正常处理新消息。
func TestTelegramBotSkipsBacklog(t *testing.T) {
	calls := botFixture(t, []map[string]any{message(50, 1001, "/start")}, []map[string]any{callback(51, 1001, "on")})
	_, rt, _, _ := subscriptionFixture(t)
	saveBotSettings(t, rt)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { rt.RunTelegramBot(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		replies := []string{}
		for _, call := range calls() {
			if call.method == "sendMessage" {
				replies = append(replies, call.body["text"].(string))
			}
		}
		if len(replies) > 0 {
			if len(replies) != 1 || strings.Contains(replies[0], "o-ui 管理菜单") {
				t.Fatal("backlog /start must be skipped; only the new callback answered", replies)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("new update was not handled")
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done
	first := calls()[0]
	if first.method != "getUpdates" || first.body["offset"] != float64(-1) {
		t.Fatal("first call should read only the latest update to skip the backlog", first)
	}
}

// 机器人一键创建与网页一致：名称“类型-日期”，不带地区，同名加(1)；分享主机无证书时用公网IP；REALITY目标默认www.amd.com。
func TestTelegramBotQuickCreate(t *testing.T) {
	_, rt, _, _ := subscriptionFixture(t)
	rt.public.fetch = func(_ context.Context, network string) (*publicAddress, error) {
		if network == "tcp6" {
			return nil, context.DeadlineExceeded
		}
		return &publicAddress{IP: "192.0.2.10", Country: "TW"}, nil
	}
	ctx := context.Background()
	if _, _, _, err := rt.botQuickCreate(ctx, "hy2", "zh"); err == nil || !strings.Contains(err.Error(), "面板证书") {
		t.Fatal("TLS presets need the panel certificate", err)
	}
	date := time.Now().Format("2006.01.02")
	first, firstClient, _, err := rt.botQuickCreate(ctx, "reality", "zh")
	if err != nil || first != "Reality-"+date {
		t.Fatal(first, err)
	}
	second, _, _, err := rt.botQuickCreate(ctx, "reality", "zh")
	if err != nil || second != "Reality-"+date+"(1)" {
		t.Fatal("same type and day should get a (1) suffix", second, err)
	}
	doc, _ := rt.state.ReadDocument(ctx, "workspace")
	var draft workspaceDraft
	if err := json.Unmarshal(doc.Data, &draft); err != nil {
		t.Fatal(err)
	}
	created := draft.Inbounds[len(draft.Inbounds)-2]
	if created.ShareHost != "192.0.2.10" || created.Listen != "0.0.0.0" || created.Connection.Target != "www.amd.com:443" || created.Port < quickPortMin || created.Port > quickPortMax {
		t.Fatal("unexpected quick-created inbound", created)
	}
	if client, ok := findClient(draft, firstClient); !ok || client.InboundID != created.ID || !client.Subscription || !client.Enabled {
		t.Fatal("quick create should add one enabled client", client, ok)
	}
}

// 立即备份：没有口令时提示设置；有口令时发送加密文件，说明用HTML排版并附返回菜单按钮，菜单不会“断掉”。
func TestTelegramBotBackupKeepsMenu(t *testing.T) {
	calls := botFixture(t)
	_, rt, _, _ := subscriptionFixture(t)
	s := saveBotSettings(t, rt)
	ctx := context.Background()
	// 未设口令时发送不加密备份（用户2026-10-22要求口令可选），说明里提醒含私钥。
	rt.telegramAction(ctx, s, "1001", "bk", "zh")
	if plain := calls()[len(calls())-1]; plain.method != "sendDocument" || !strings.Contains(plain.body["caption"].(string), "未加密") {
		t.Fatal("backup without a password should send a plain backup", plain)
	}
	s.BackupPassword = "backup-passphrase-for-tests"
	rt.telegramAction(ctx, s, "1001", "bk", "zh")
	last := calls()[len(calls())-1]
	caption, _ := last.body["caption"].(string)
	markup, _ := last.body["reply_markup"].(string)
	if last.method != "sendDocument" || last.body["chat_id"] != "1001" || last.body["parse_mode"] != "HTML" || !strings.Contains(caption, "o-ui 加密备份") || !strings.Contains(caption, "备份时间") || !strings.Contains(markup, `"m"`) {
		t.Fatal("backup should be sent as a document with a caption and the menu button", last)
	}
}

// 整数部分的0不能被当作小数尾零删掉（700 KB曾显示成7 KB）。
func TestHumanBytesKeepsWholeNumbers(t *testing.T) {
	for n, want := range map[uint64]string{219: "219 B", 700_000: "700 KB", 250_000_000: "250 MB", 100e9: "100 GB", 10_000_000: "10 MB", 1_500_000: "1.5 MB", 2_850_000: "2.85 MB", 1_000_000: "1 MB"} {
		if got := humanBytes(n); got != want {
			t.Fatalf("%d: %q != %q", n, got, want)
		}
	}
}

func TestTelegramLiveStatusUsesUnblockedIPs(t *testing.T) {
	now := time.Now()
	draft := workspaceDraft{
		Inbounds: []inboundDraft{{ID: "a", Enabled: true, Port: 8443}, {ID: "b", Enabled: true, Port: 9443}},
		Clients:  []clientDraft{{ID: "shared", Enabled: true, InboundID: "a", InboundIDs: []string{"a", "b"}}, {ID: "idle", Enabled: true, InboundID: "a"}},
	}
	ledger := traffic.Empty()
	ledger.LastOnline = map[string]time.Time{"idle": now, "shared": now.Add(-time.Hour)}
	ip := "192.0.2.1"
	online := map[string][]onlineIP{"shared": {{IP: ip}}}
	ban := ipBan{IP: ip, Port: 8443, Protocol: "tcp", ClientID: "idle", Until: now.Add(-time.Minute)}
	check := func(bans []ipBan, known bool) trafficSnapshot {
		views := ipLimitClients(ipSample{online: online}, ipLimitRecord{Bans: bans}, ipLimitTargetsFromDraft(draft), known, now)
		status := telegramSnapshots(draft, ledger, views, true, true, now)
		if status["idle"].online || !status["idle"].recentTraffic || status["shared"].recentTraffic || onlineUnknown(status) {
			t.Fatal("notification traffic and current IP status must be independent")
		}
		return status["shared"]
	}
	if !check([]ipBan{ban}, true).online || check([]ipBan{ban}, false).online {
		t.Fatal("partial ban with another known endpoint should remain online")
	}
	second := ban
	second.Port = 9443
	if check([]ipBan{ban, second}, true).online {
		t.Fatal("pending releases still block both endpoints")
	}
	expired := now.UnixMilli()
	draft.Clients[0].ExpiresAt = &expired
	if check(nil, true).online {
		t.Fatal("expired account must not be online")
	}
	draft.Clients[0].ExpiresAt = nil
	status := telegramSnapshots(draft, ledger, nil, true, true, now)
	if !onlineUnknown(status) || !strings.Contains(clientDetail(draft.Clients[0], "a", status["shared"], "en"), "unavailable") {
		t.Fatal("sampling failure must not be reported as offline")
	}
}

func TestTelegramIPLimitDisplay(t *testing.T) {
	now := time.Now()
	client := clientDraft{ID: "one", Name: "A&B", Enabled: true, InboundID: "a", IPLimit: 1}
	draft := workspaceDraft{Clients: []clientDraft{client}, Inbounds: []inboundDraft{{ID: "a", Enabled: true, Port: 8443}}}
	targets := ipLimitTargetsFromDraft(draft)
	online := map[string][]onlineIP{"one": {{IP: "192.0.2.1"}, {IP: "192.0.2.2"}, {IP: "192.0.2.3"}, {IP: "192.0.2.3"}}}
	status := func(limit int, bans ...ipBan) trafficSnapshot {
		target := targets[client.ID]
		target.Limit = limit
		targets[client.ID] = target
		views := ipLimitClients(ipSample{online: online}, ipLimitRecord{Bans: bans}, targets, true, now)
		return telegramSnapshots(draft, traffic.Empty(), views, true, true, now)[client.ID]
	}
	over := status(2)
	text := clientDetail(client, "a", over, "zh")
	if !strings.Contains(text, "A&amp;B") || !strings.Contains(text, "🔴 <b>3 / 2 在线 IP · 超限</b>") {
		t.Fatal(text)
	}
	// 通过本地 Bot API 模拟器检查真正发送的键盘，按钮只含纯文本。
	calls := botFixture(t)
	send := func(s trafficSnapshot) string {
		telegramReply(context.Background(), telegramFixtureToken, "1001", s.text("en"), [][]tgButton{{clientListButton(client, s, "zh")}})
		_, keyboard := lastReply(t, calls())
		return keyboard
	}
	if keyboard := send(over); !strings.Contains(keyboard, `"style":"danger"`) || !strings.Contains(keyboard, `"callback_data":"c:one"`) || !strings.Contains(keyboard, "IP 超限 3/2") {
		t.Fatal(keyboard)
	}
	grace := ipGraceWindow{}.observe(now, 2, 0, 30)
	views := ipLimitClients(ipSample{online: online, grace: map[string]ipGraceWindow{"one": grace}}, ipLimitRecord{}, targets, true, now)
	waiting := telegramSnapshots(draft, traffic.Empty(), views, true, true, now)[client.ID]
	if !strings.Contains(waiting.text("zh"), "🟡 3 / 2 在线 IP · 宽限中") || !strings.Contains(waiting.text("en"), "Grace period") || strings.Contains(send(waiting), "danger") {
		t.Fatal("宽限期内只用黄色提示，不能标为已封禁")
	}
	ban := ipBan{ClientID: client.ID, IP: "192.0.2.1", Port: 8443, Protocol: "tcp", Until: now.Add(time.Minute)}
	applied := status(2, ban)
	if applied.overLimit() || !strings.Contains(applied.text("zh"), "2 / 2 在线 IP · 🔴 <b>超限已封禁</b>") || strings.Contains(send(applied), "danger") {
		t.Fatal(applied)
	}
	shared, manual, pending := ban, ban, ban
	shared.ClientID = "other"
	manual.Manual = true
	pending.Until = now
	unknown := telegramSnapshots(draft, traffic.Empty(), nil, true, true, now)[client.ID]
	for _, s := range []trafficSnapshot{status(0), status(3), status(2, shared), status(2, manual), status(2, pending), unknown} {
		if s.overLimit() || s.autoBanned || strings.Contains(s.text("zh"), "🔴") || strings.Contains(send(s), "style") {
			t.Fatalf("未超限或无法判断时不得标红：%+v", s)
		}
	}
	if status(0).text("zh") != "3 / ∞ 在线 IP" || unknown.text("zh") != "— / 1 在线 IP" {
		t.Fatal("不限和采集异常必须区分")
	}
	event := onlineEvent{client: client, online: true, traffic: over}
	history := []string{"192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"}
	if !strings.Contains(onlineMessage(event, nil, history, "en"), "🔴 <b>3 / 2 online IPs · Over limit</b>") {
		t.Fatal("上线通知须使用实时在线数")
	}
	event.traffic = status(3)
	if strings.Contains(onlineMessage(event, nil, history, "zh"), "🔴") {
		t.Fatal("会话历史 IP 数不能触发超限")
	}
	event.traffic, event.online = over, false
	if strings.Contains(onlineMessage(event, nil, history, "zh"), "🔴") {
		t.Fatal("下线通知不能把历史 IP 标为当前超限")
	}
}
