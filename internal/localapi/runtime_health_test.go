package localapi

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"independent-panel/internal/engine"
)

func runtimeAlert(t *testing.T, calls func() []botCall, count int, want string) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for len(calls()) < count && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	got := calls()
	if len(got) != count || got[count-1].method != "sendMessage" || got[count-1].body["chat_id"] != "1001" {
		t.Fatal("管理员消息数量或接收人错误", len(got))
	}
	text, _ := lastReply(t, got)
	if !strings.Contains(text, want) || !strings.Contains(text, "🔴") || strings.Contains(text, telegramFixtureToken) || strings.Contains(text, "/tmp/") {
		t.Fatal("停机提醒缺失或包含敏感字段")
	}
}

func TestRuntimeExitAlertOnceAndHistory(t *testing.T) {
	t.Setenv("O_UI_DEFAULT_LANG", "zh")
	calls := botFixture(t)
	s, rt, handler, cookie := subscriptionFixture(t)
	saveBotSettings(t, rt)
	ctx := context.Background()
	start := time.Now().UTC()
	event := engine.Status{UnexpectedExit: true, ExitedAt: &start, Exit: &engine.ExitInfo{Code: -1, Signal: int(syscall.SIGKILL)}}
	rt.mu.Lock()
	rt.observeExit(engine.Status{})
	rt.observeExit(event)
	rt.observeExit(event)
	rt.mu.Unlock()
	runtimeAlert(t, calls, 1, "SIGKILL (9)")
	doc, err := s.ReadDocument(ctx, incidentDocument)
	if err != nil || doc.Revision != 1 || strings.Contains(string(doc.Data), rt.root) {
		t.Fatal("事件重复写入或包含路径")
	}
	restored := Runtime{state: s}
	restored.loadIncident(ctx)
	if f := restored.lastIncident; f == nil || !f.At.Equal(start) || !strings.Contains(f.message("en"), "SIGKILL") {
		t.Fatal("重载丢失退出记录")
	}
	req := httptest.NewRequest("GET", "http://127.0.0.1:5180/api/runtime/status", nil)
	req.RemoteAddr = "127.0.0.1:1234"
	req.AddCookie(cookie)
	req.Header.Set("X-O-UI-Lang", "en")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	var view runtimeView
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &view) != nil || view.LastIncident == nil || !strings.Contains(view.LastIncident.Reason, "exited unexpectedly") || strings.Contains(w.Body.String(), rt.root) {
		t.Fatal("脱敏状态接口异常", w.Code)
	}
	next := start.Add(time.Second)
	event.ExitedAt = &next
	event.Exit = &engine.ExitInfo{Code: 17, Supervisor: true}
	rt.mu.Lock()
	rt.observeExit(event)
	rt.observeExit(event)
	rt.mu.Unlock()
	runtimeAlert(t, calls, 2, "监督进程意外退出 · 退出码 17")
}

func TestRuntimeResumeFailureAndStop(t *testing.T) {
	t.Setenv("O_UI_DEFAULT_LANG", "zh")
	id := strings.Repeat("a", 32)
	t.Setenv("INVOCATION_ID", id)
	calls := botFixture(t)
	s, rt, _, _ := subscriptionFixture(t)
	saveBotSettings(t, rt)
	ctx := context.Background()
	if running, err := rt.ResumeOnStart(ctx); running || err != nil {
		t.Fatal(err)
	}
	report := filepath.Join(rt.root, "startup-check")
	data, err := os.ReadFile(report)
	if err != nil || string(data) != id+" stopped 0 0 \n" {
		t.Fatal("未区分主动停止")
	}
	historyFixture(t, rt)
	rt.mu.Lock()
	err = rt.setAutoResume(ctx, true)
	rt.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = rt.ResumeOnStart(cancelled); err == nil {
		t.Fatal("应停止已取消的恢复")
	}
	if doc, _ := s.ReadDocument(ctx, incidentDocument); doc.Revision != 0 {
		t.Fatal("主动取消或未要求启动时误报")
	}
	if running, err := rt.ResumeOnStart(ctx); err == nil || running {
		t.Fatal("缺少精确版本却报告已恢复")
	}
	runtimeAlert(t, calls, 1, "原核心缺失或校验失败")
	data, err = os.ReadFile(report)
	info, statErr := os.Stat(report)
	if err != nil || statErr != nil || info.Mode().Perm() != 0600 || string(data) != id+" failed 0 0 \n" {
		t.Fatal("启动检查结果或权限错误")
	}
	rt.mu.Lock()
	err = rt.stop(ctx)
	view := rt.runtimeView("zh")
	rt.mu.Unlock()
	if err != nil || view.Check.State != "stopped" || view.LastIncident == nil || len(calls()) != 1 {
		t.Fatal("手动停止应保留记录且不报警")
	}
	if doc, _ := s.ReadDocument(ctx, incidentDocument); doc.Revision != 1 {
		t.Fatal("同一故障重复写入")
	}
}

func TestRuntimeGuardAlertAfterRetry(t *testing.T) {
	t.Setenv("O_UI_DEFAULT_LANG", "zh")
	calls := botFixture(t)
	_, rt, _, _ := subscriptionFixture(t)
	saveBotSettings(t, rt)
	record, _ := historyFixture(t, rt)
	c := record.Candidate
	c.Binary = filepath.Join(t.TempDir(), "xray")
	c.StatsAddress = "unix://" + filepath.Join(rt.root, "stats.sock")
	if err := os.WriteFile(c.PolicyFile, []byte(`{"clients":{"a":{},"b":{}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(c.Binary, []byte(`#!/bin/sh
if [ "$1" = api ]; then
  : > queried
  exit 1
fi
[ "$2" = -test ] && exit 0
exec sleep 60
`), 0700); err != nil {
		t.Fatal(err)
	}
	rt.mu.Lock()
	err := rt.engine.Apply(context.Background(), c)
	rt.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err = os.Stat(filepath.Join(filepath.Dir(c.Binary), "queried")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("没有采样")
		}
		time.Sleep(10 * time.Millisecond)
	}
	rt.mu.Lock()
	first := rt.runtimeView("zh")
	rt.mu.Unlock()
	if !first.Running || first.LastIncident != nil || len(calls()) != 0 {
		t.Fatal("单次统计失败不应停机或通知")
	}
	runtimeAlert(t, calls, 1, "保护停机，流量查询失败")
	rt.mu.Lock()
	after := rt.runtimeView("zh")
	rt.mu.Unlock()
	if after.Running || after.Check.State != "failed" || after.LastIncident == nil {
		t.Fatal("缺少保护停机结果")
	}
}
