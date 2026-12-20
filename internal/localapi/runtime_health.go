package localapi

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"log"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"independent-panel/internal/config"
	"independent-panel/internal/engine"
	"independent-panel/internal/i18n"
)

type listenerCheck struct {
	State   string    `json:"state"`
	Ready   int       `json:"ready"`
	Total   int       `json:"total"`
	Missing []string  `json:"missing,omitempty"`
	At      time.Time `json:"at,omitzero"`
	started time.Time
}

type runtimeView struct {
	engine.Status
	Check        listenerCheck `json:"check"`
	LastIncident *incidentView `json:"lastIncident,omitempty"`
}

type incidentView struct {
	At     time.Time `json:"at"`
	Reason string    `json:"reason"`
}

// 调用方持有 rt.mu。自检是启动快照，只对同一核心实例有效。
func (rt *Runtime) runtimeView(lang string) runtimeView {
	status := rt.engine.Status()
	check := rt.check
	switch {
	case status.UnexpectedExit:
		check = listenerCheck{State: "failed"}
	case status.Running && (status.StartedAt == nil || !status.StartedAt.Equal(check.started)):
		check = listenerCheck{State: "unknown", Total: status.Inbounds}
	case !status.Running && !check.started.IsZero():
		check = listenerCheck{State: "stopped"}
	}
	result := runtimeView{Status: status, Check: check}
	if f := rt.lastIncident; f != nil {
		result.LastIncident = &incidentView{At: f.At, Reason: f.message(lang)}
	}
	return result
}

func (rt *Runtime) checkInbounds(c engine.Candidate, started time.Time) {
	check := listenerCheck{State: "unknown", Total: c.Inbounds, started: started}
	var cfg struct {
		Inbounds []config.CompiledInbound `json:"inbounds"`
	}
	data, err := rt.snapshotFile(c.File)
	if err == nil && json.Unmarshal(data, &cfg) == nil && len(cfg.Inbounds) == c.Inbounds {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		for attempt := 0; attempt < 3; attempt++ {
			missing, ok := rt.engine.CheckListeners(ctx, started, cfg.Inbounds)
			if ctx.Err() != nil {
				break
			}
			if ok && len(missing) == 0 {
				check.State, check.Ready = "ready", c.Inbounds
				break
			}
			if attempt == 2 {
				if ok {
					check.State, check.Ready, check.Missing = "missing", c.Inbounds-len(missing), missing
				}
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
	}
	check.At = time.Now().UTC()
	rt.check = check
	rt.logs.Add("xray.listeners." + check.State)
	if check.State == "missing" && rt.engine.Status().Running {
		rt.notifyRuntime(check.At, i18n.Pick(telegramLang(), "Xray 入站监听不完整", "Xray listeners missing"), check.summary(telegramLang()))
	}
}

func (c listenerCheck) summary(lang string) string {
	switch c.State {
	case "ready":
		return fmt.Sprintf(i18n.Pick(lang, "启动自检通过 %d/%d", "Startup check passed %d/%d"), c.Ready, c.Total)
	case "missing":
		ports := c.Missing
		more := ""
		if len(ports) > 12 {
			ports = ports[:12]
			more = i18n.Pick(lang, "… 完整列表见面板首页", "… See dashboard for the full list")
		}
		return fmt.Sprintf(i18n.Pick(lang, "启动自检 %d/%d，缺少监听 %s", "Startup check %d/%d, missing %s"), c.Ready, c.Total, strings.Join(ports, ", ")+more)
	case "unknown":
		return i18n.Pick(lang, "未能核实入站监听", "Could not verify inbound listeners")
	}
	return ""
}

// 安装程序仅在本次 systemd 启动中读取这一份汇总，不依赖网页登录态或已保存草稿。
func (rt *Runtime) writeStartupCheck() {
	id := os.Getenv("INVOCATION_ID")
	if len(id) != 32 || strings.Trim(id, "0123456789abcdef") != "" {
		return
	}
	check := rt.runtimeView("zh").Check
	missing := check.Missing
	if len(missing) > 12 {
		missing = missing[:12]
	}
	data := fmt.Sprintf("%s %s %d %d %s\n", id, check.State, check.Ready, check.Total, strings.Join(missing, ","))
	tmp, err := os.CreateTemp(rt.root, ".startup-*")
	if err == nil {
		defer os.Remove(tmp.Name())
		_, err = tmp.WriteString(data)
		if closeErr := tmp.Close(); err == nil {
			err = closeErr
		}
		if err == nil {
			err = os.Rename(tmp.Name(), filepath.Join(rt.root, "startup-check"))
		}
	}
	if err != nil {
		log.Print("xray.listeners: startup_report_failed")
	}
}

const incidentDocument = "runtime-last-incident"

type runtimeIncident struct {
	At   time.Time        `json:"at"`
	Code string           `json:"code"`
	Exit *engine.ExitInfo `json:"exit,omitempty"`
}

var incidentReasons = map[string]string{
	"exit":              i18n.T("Xray 意外退出", "Xray exited unexpectedly"),
	"guard.query":       i18n.T("保护停机，流量查询失败", "Protective stop, traffic query failed"),
	"guard.timeout":     i18n.T("保护停机，流量查询超时", "Protective stop, traffic query timed out"),
	"guard.save":        i18n.T("保护停机，流量检查点保存失败", "Protective stop, traffic checkpoint could not be saved"),
	"guard.invalid":     i18n.T("保护停机，统计或流量账本异常", "Protective stop, invalid statistics or traffic ledger"),
	"guard.policy":      i18n.T("保护停机，限制策略或账本无法校验", "Protective stop, policy or ledger verification failed"),
	"guard.limit":       i18n.T("保护停机，到期或额度限制执行失败", "Protective stop, expiry or quota enforcement failed"),
	"guard.due":         i18n.T("保护停机，流量查询失败且有待执行的限制", "Protective stop, traffic query failed with limits due"),
	"resume.history":    i18n.T("自动恢复失败，运行历史无法读取或校验", "Auto-resume failed, run history unreadable or invalid"),
	"resume.config":     i18n.T("自动恢复失败，无法准备已应用配置", "Auto-resume failed, cannot prepare the applied configuration"),
	"resume.binary":     i18n.T("自动恢复失败，原核心缺失或校验失败", "Auto-resume failed, original core missing or failed verification"),
	"resume.tls":        i18n.T("自动恢复失败，历史证书无效或已过期", "Auto-resume failed, previous certificate invalid or expired"),
	"resume.apply":      i18n.T("自动恢复失败，预检、启动或运行状态保存失败", "Auto-resume failed during preflight, startup or state persistence"),
	"resume.busy":       i18n.T("自动恢复失败，核心报告端口被占用", "Auto-resume failed, core reported an address in use"),
	"resume.permission": i18n.T("自动恢复失败，核心报告权限不足", "Auto-resume failed, core reported permission denied"),
	"resume.stats":      i18n.T("自动恢复失败，统计初始化失败", "Auto-resume failed, statistics initialization failed"),
	"apply.failed":      i18n.T("配置切换失败，旧核心也未能恢复", "Configuration switch failed and the previous core could not be restored"),
	"apply.stats":       i18n.T("启动后统计初始化失败，已保护停机", "Protective stop, statistics initialization failed after startup"),
	"apply.save":        i18n.T("运行状态保存失败，已保护停机", "Protective stop, could not save runtime state"),
}

func (f runtimeIncident) message(lang string) string {
	text := i18n.Translate(incidentReasons[f.Code], lang)
	if f.Code == "exit" && f.Exit != nil {
		if f.Exit.Supervisor {
			text = i18n.Pick(lang, "Xray 监督进程意外退出", "Xray supervisor exited unexpectedly")
		}
		if f.Exit.Signal > 0 {
			signal := syscall.Signal(f.Exit.Signal)
			name := map[syscall.Signal]string{syscall.SIGKILL: "SIGKILL", syscall.SIGTERM: "SIGTERM", syscall.SIGINT: "SIGINT", syscall.SIGSEGV: "SIGSEGV", syscall.SIGABRT: "SIGABRT"}[signal]
			if name == "" {
				name = signal.String()
			}
			return fmt.Sprintf("%s · %s (%d)", text, name, f.Exit.Signal)
		}
		if f.Exit.Code >= 0 {
			return fmt.Sprintf(i18n.Pick(lang, "%s · 退出码 %d", "%s · exit code %d"), text, f.Exit.Code)
		}
	}
	return text
}

func (rt *Runtime) loadIncident(ctx context.Context) {
	doc, err := rt.state.ReadDocument(ctx, incidentDocument)
	var f runtimeIncident
	if err == nil && json.Unmarshal(doc.Data, &f) == nil && !f.At.IsZero() && incidentReasons[f.Code] != "" {
		rt.lastIncident = &f
	}
}

// 只保存已知分类、时间和进程退出状态。原始错误可能含路径、用户或认证信息。
func (rt *Runtime) recordIncident(f runtimeIncident) {
	if incidentReasons[f.Code] == "" {
		return
	}
	if f.At.IsZero() {
		f.At = time.Now().UTC()
	}
	rt.lastIncident = &f
	rt.check = listenerCheck{State: "failed", At: f.At}
	log.Printf("xray.incident: %s %s", f.Code, f.message("zh"))
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	doc, err := rt.state.ReadDocument(ctx, incidentDocument)
	if err == nil {
		data, _ := json.Marshal(f)
		_, err = rt.state.SaveDocument(ctx, incidentDocument, doc.Revision, data)
	}
	if err != nil {
		log.Print("xray.incident: save_failed")
	}
	lang := telegramLang()
	rt.notifyRuntime(f.At, i18n.Pick(lang, "Xray 停机提醒", "Xray stopped"), f.message(lang))
}

func (rt *Runtime) observeExit(status engine.Status) bool {
	if !status.UnexpectedExit || status.ExitedAt == nil {
		return false
	}
	if !rt.reportedExit.Equal(*status.ExitedAt) {
		rt.reportedExit = *status.ExitedAt
		rt.recordIncident(runtimeIncident{At: *status.ExitedAt, Code: "exit", Exit: status.Exit})
	}
	return true
}

func (rt *Runtime) notifyRuntime(at time.Time, title, detail string) {
	// 在事件发生时确定通知对象，网络发送不占用运行锁。
	readCtx, stop := context.WithTimeout(context.Background(), time.Second)
	s, _, err := readTelegram(readCtx, rt.state)
	stop()
	if err != nil || !s.Enabled || s.Token == "" || len(s.chats()) == 0 {
		return
	}
	s = rt.telegramIdentity(s)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		text := "🔴 <b>" + html.EscapeString(title) + "</b>\n" + html.EscapeString(detail) + "\n⏰ " + at.Local().Format("2006-01-02 15:04:05 MST")
		if _, err := telegramBroadcast(ctx, s, text); err != nil {
			log.Print("xray.incident: telegram_failed")
		}
	}()
}
