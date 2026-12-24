package localapi

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func setImmediateIPLimit(t *testing.T, rt *Runtime) {
	t.Helper()
	if _, err := rt.state.SaveDocument(context.Background(), ipLimitSettingsDocument, 0, json.RawMessage(`{"graceSeconds":0}`)); err != nil {
		t.Fatal(err)
	}
}

// 在隔离库里推进采样时钟。所有地址均为测试数据，不执行真实防火墙命令。
func TestIPLimitGraceNetworkHandoff(t *testing.T) {
	s, rt, _, _ := subscriptionFixture(t)
	ctx := context.Background()
	doc, _ := s.ReadDocument(ctx, "workspace")
	var draft workspaceDraft
	if err := json.Unmarshal(doc.Data, &draft); err != nil {
		t.Fatal(err)
	}
	draft.Clients[0].IPLimit = 1
	data, _ := json.Marshal(draft)
	if _, err := s.SaveDocument(ctx, "workspace", doc.Revision, data); err != nil {
		t.Fatal(err)
	}
	originalBan, originalSample := runIPBan, sampleOnlineIPs
	t.Cleanup(func() { runIPBan, sampleOnlineIPs = originalBan, originalSample })
	var online []onlineIP
	var sampleErr error
	failBan := false
	attempts := 0
	sampleOnlineIPs = func(context.Context, *Runtime) (map[string][]onlineIP, error) {
		return map[string][]onlineIP{"client-client-one": online}, sampleErr
	}
	runIPBan = func(_ context.Context, args ...string) (string, error) {
		if args[0] == "ban" {
			attempts++
			if failBan {
				return "", errIPLimitHelper
			}
		}
		return "ok", nil
	}
	const wifi, mobile, third = "192.0.2.1", "192.0.2.2", "192.0.2.3"
	start := time.Now().Truncate(time.Second)
	tick := func(sec int, ips ...string) []ipBan {
		t.Helper()
		now := start.Add(time.Duration(sec) * time.Second)
		online = nil
		for index, ip := range ips {
			online = append(online, onlineIP{IP: ip, LastSeen: now.Add(time.Duration(index-len(ips)) * time.Second)})
		}
		rt.ipLimitTick(ctx, now)
		rec, _, err := readIPLimit(ctx, s)
		if err != nil {
			t.Fatal(err)
		}
		return rec.Bans
	}
	expect := func(sec int, duration time.Duration, ips ...string) {
		t.Helper()
		bans := tick(sec, ips...)
		if duration == 0 {
			if len(bans) != 0 {
				t.Fatalf("第 %d 秒不应封禁", sec)
			}
			return
		}
		if len(bans) != len(ips)-1 || len(bans) == 0 {
			t.Fatalf("第 %d 秒封禁数量异常 %d", sec, len(bans))
		}
		for _, ban := range bans {
			if ban.IP == ips[len(ips)-1] || !ban.Until.Equal(start.Add(time.Duration(sec)*time.Second+duration)) {
				t.Fatalf("第 %d 秒未保留最新 IP 或封禁时长有误", sec)
			}
		}
	}
	expect(0, 0, wifi)
	expect(10, 0, wifi, mobile)
	expect(20, 0, wifi, mobile)
	expect(30, 0, mobile)
	expect(1800, 0, mobile)
	expect(1810, 0, mobile, wifi)
	expect(1820, 0, wifi)
	if attempts != 0 || len(rt.iplimit.notified) != 0 {
		t.Fatal("短暂切网不应下发规则或触发通知")
	}

	// 持续超限，采样异常后重新观察，助手失败不记次数。同轮多 IP 只算一次。
	expect(1830, 0, wifi, mobile)
	expect(1840, 0, wifi, mobile)
	sampleErr = errors.New("sample error")
	expect(1850, 0, wifi, mobile)
	sampleErr = nil
	for sec := 1860; sec < 1890; sec += 10 {
		expect(sec, 0, wifi, mobile, third)
	}
	failBan = true
	expect(1890, 0, wifi, mobile, third)
	failBan = false
	expect(1900, time.Minute, wifi, mobile, third)
	expect(1910, 0)
	rt.iplimit = newIPLimiter()
	for sec := 1920; sec < 1950; sec += 10 {
		expect(sec, 0, third, wifi)
	}
	expect(1950, 3*time.Minute, third, wifi)
	expect(1960, 0)
	for sec := 1970; sec < 2000; sec += 10 {
		expect(sec, 0, mobile, third)
	}
	expect(2000, 10*time.Minute, mobile, third)
	expect(2010, 0)
	expect(3800, 0, wifi)
	for sec := 3810; sec < 3840; sec += 10 {
		expect(sec, 0, wifi, mobile)
	}
	expect(3840, time.Minute, wifi, mobile)
}

func TestIPLimitGraceSettings(t *testing.T) {
	client, state := settingsFixture(t)
	const path = "/api/panel/iplimit"
	get := func(want int, revision int64) {
		t.Helper()
		var result struct {
			Revision int64           `json:"revision"`
			Data     ipLimitSettings `json:"data"`
		}
		w := client.call("GET", path, nil)
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Revision != revision || result.Data.GraceSeconds != want {
			t.Fatal("宽限期读回值或修订不符合预期")
		}
	}
	put := func(data any, revision, want int) {
		t.Helper()
		w := client.call("PUT", path, map[string]any{"revision": revision, "data": data})
		if w.Code != want {
			t.Fatalf("状态码 %d，预期 %d", w.Code, want)
		}
	}
	get(30, 0)
	for _, invalid := range []any{-1, 3601, 0.5, "0", nil} {
		put(map[string]any{"graceSeconds": invalid}, 0, 400)
	}
	put(map[string]any{}, 0, 400)
	put(map[string]any{"graceSeconds": 0, "other": true}, 0, 400)
	put(ipLimitSettings{GraceSeconds: 0}, 0, 200)
	put(ipLimitSettings{GraceSeconds: 60}, 0, 409)
	get(0, 1)
	put(ipLimitSettings{GraceSeconds: 3600}, 1, 200)
	get(3600, 2)
	if _, rev, err := readIPLimit(context.Background(), state); err != nil || rev != 0 {
		t.Fatal("设置保存不能修改已有封禁")
	}
}

func TestIPLimitGraceContinuity(t *testing.T) {
	now := time.Now()
	window := ipGraceWindow{}.observe(now, 1, 0, 30)
	for _, next := range []ipGraceWindow{
		window.observe(now.Add(10*time.Second), 2, 0, 30),
		window.observe(now.Add(10*time.Second), 1, 1, 45),
		window.observe(now.Add(30*time.Second), 1, 0, 30),
	} {
		if !next.until.After(window.until) {
			t.Fatal("上限、设置修订变更或长期无采样时应重新计时")
		}
	}
	targets := map[string]ipLimitTarget{"one": {Limit: 1, Endpoints: []ipEndpoint{{Port: 8443, Protocol: "tcp"}}}}
	sample := ipSample{online: map[string][]onlineIP{"one": {{IP: "192.0.2.1"}, {IP: "192.0.2.2"}}}, grace: map[string]ipGraceWindow{"one": window}, graceSeconds: 30}
	payload := buildIPLimitViewPayload(sample, ipLimitRecord{}, 0, 0, targets, true, true, now)
	view := payload["clients"].(map[string]*ipLimitClientView)["one"]
	if view.GraceUntil == nil || !view.GraceUntil.Equal(now.Add(30*time.Second)) || payload["graceSeconds"] != 30 {
		t.Fatal("应返回服务器计算的截止时间和全局宽限期")
	}
	record := ipLimitRecord{Bans: []ipBan{{ClientID: "one", IP: "192.0.2.1", Manual: true, Until: now.Add(time.Hour), Port: 8443, Protocol: "tcp"}}}
	if ipLimitClients(sample, record, targets, true, now)["one"].GraceUntil != nil {
		t.Fatal("手动处理后已恢复正常，不能沿用旧的宽限提示")
	}
}
