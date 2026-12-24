package localapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"independent-panel/internal/i18n"
	"independent-panel/internal/store"
)

const (
	ipLimitSettingsDocument = "iplimit-settings"
	ipPenaltyReset          = 30 * time.Minute
)

type ipLimitSettings struct {
	GraceSeconds int `json:"graceSeconds"`
}

func parseIPLimitSettings(data json.RawMessage) (ipLimitSettings, error) {
	var input struct {
		GraceSeconds *int `json:"graceSeconds"`
	}
	if decodeStrict(data, &input) != nil || input.GraceSeconds == nil || *input.GraceSeconds < 0 || *input.GraceSeconds > 3600 {
		return ipLimitSettings{}, i18n.New("IP 超限宽限期须为 0 至 3600 的整数秒", "IP limit grace period must be a whole number of seconds from 0 to 3600")
	}
	return ipLimitSettings{GraceSeconds: *input.GraceSeconds}, nil
}

func readIPLimitSettings(ctx context.Context, state *store.Store) (ipLimitSettings, int64, error) {
	doc, err := state.ReadDocument(ctx, ipLimitSettingsDocument)
	if err != nil {
		return ipLimitSettings{}, 0, err
	}
	if doc.Revision == 0 {
		return ipLimitSettings{GraceSeconds: 30}, 0, nil
	}
	settings, err := parseIPLimitSettings(doc.Data)
	return settings, doc.Revision, err
}

// 宽限期独立保存，不重启核心，也不改动面板访问及证书设置。
func registerIPLimitSettings(mux *http.ServeMux, state *store.Store) {
	mux.HandleFunc("GET /api/panel/iplimit", func(w http.ResponseWriter, r *http.Request) {
		s, revision, err := readIPLimitSettings(r.Context(), state)
		if err != nil {
			respond(w, 500, map[string]string{"error": i18n.T("读取 IP 超限设置失败", "Failed to read IP limit settings")})
			return
		}
		respond(w, 200, map[string]any{"revision": revision, "data": s})
	})
	mux.HandleFunc("PUT /api/panel/iplimit", func(w http.ResponseWriter, r *http.Request) {
		var request store.Document
		if !readJSON(w, r, &request, 1024) {
			return
		}
		settings, err := parseIPLimitSettings(request.Data)
		if err != nil {
			respond(w, 400, map[string]string{"error": err.Error()})
			return
		}
		data, _ := json.Marshal(settings)
		doc, err := state.SaveDocument(r.Context(), ipLimitSettingsDocument, request.Revision, data)
		if err != nil {
			code, message := 500, i18n.T("保存 IP 超限设置失败", "Failed to save IP limit settings")
			if errors.Is(err, store.ErrConflict) {
				code, message = 409, err.Error()
			}
			respond(w, code, map[string]string{"error": message})
			return
		}
		respond(w, 200, doc)
	})
}

// 仅跨连续有效采样保留宽限期。恢复正常、丢失采样或策略变化后重新计时。
type ipGraceWindow struct {
	limit       int
	revision    int64
	last, until time.Time
}

func (g ipGraceWindow) observe(now time.Time, limit int, revision int64, seconds int) ipGraceWindow {
	if g.limit != limit || g.revision != revision || now.Before(g.last) || now.Sub(g.last) >= 2*ipLimitInterval {
		g = ipGraceWindow{limit: limit, revision: revision, until: now.Add(time.Duration(seconds) * time.Second)}
	}
	g.last = now
	return g
}

// 按客户端记录成功执行的轮次，和封禁记录一起保存。提前解封不会清除次数。
type ipPenalty struct {
	Count int       `json:"count"`
	Last  time.Time `json:"last"`
}

func (p ipPenalty) next(now time.Time) (ipPenalty, int) {
	minutes := [...]int{1, 3, 10}
	index := min(max(p.Count, 0), len(minutes)-1)
	return ipPenalty{Count: index + 1, Last: now}, minutes[index]
}
