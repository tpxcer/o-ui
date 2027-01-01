package localapi

import (
	"crypto/rand"
	"encoding/json"
	"reflect"
	"testing"
)

func TestCompileLegacyOutbounds(t *testing.T) {
	// 仅在测试内生成临时字段值，断言失败不打印配置。
	value := rand.Text()
	for _, tc := range []struct {
		protocol string
		fields   map[string]any
	}{
		{"vless", map[string]any{"id": value, "encryption": "none", "flow": "xtls-rprx-vision", "level": float64(1)}},
		{"vmess", map[string]any{"id": value, "security": "auto", "email": "qa"}},
		{"trojan", map[string]any{"password": value}},
		{"shadowsocks", map[string]any{"method": "aes-128-gcm", "password": value}},
		{"socks", map[string]any{"user": "qa", "pass": value}},
		{"http", map[string]any{"user": "qa", "pass": value}},
		{"http", nil},
		{"socks", nil},
	} {
		t.Run(tc.protocol, func(t *testing.T) {
			endpoint := map[string]any{"address": "example.test", "port": float64(443)}
			want := map[string]any{"address": "example.test", "port": float64(443)}
			for k, v := range tc.fields {
				want[k] = v
			}
			field := "servers"
			switch tc.protocol {
			case "vless", "vmess":
				field = "vnext"
				endpoint["users"] = []any{tc.fields}
			case "socks", "http":
				if tc.fields != nil {
					endpoint["users"] = []any{tc.fields}
				}
			default:
				endpoint = want
			}
			stream := map[string]any{"sockopt": map[string]any{"dialerProxy": "upstream"}}
			outbounds, _ := json.Marshal([]any{
				map[string]any{"tag": "proxy", "protocol": tc.protocol, "settings": map[string]any{field: []any{endpoint}}, "streamSettings": stream},
				map[string]any{"tag": "upstream", "protocol": "http", "settings": map[string]any{"servers": []any{map[string]any{"address": "example.test", "port": 8080}}}},
			})
			data := probeDraft(t, string(outbounds), "https://example.test/")
			original := string(data)
			full, err := compileSettings(data)
			if err != nil {
				t.Fatal(err)
			}
			probe, _, err := outboundProbeConfig(data, "proxy", "/tmp/test.sock")
			if err != nil {
				t.Fatal(err)
			}
			for _, cfg := range []map[string]any{full, probe} {
				items := cfg["outbounds"].([]map[string]any)
				if len(items) != 2 || !reflect.DeepEqual(items[0]["settings"], want) || !reflect.DeepEqual(items[0]["streamSettings"], stream) {
					t.Fatal("出站参数转换错误")
				}
				if items[1]["tag"] != "upstream" || items[1]["settings"].(map[string]any)["port"] != float64(8080) {
					t.Fatal("链式依赖转换错误")
				}
			}
			if string(data) != original {
				t.Fatal("改写了原始草稿")
			}
		})
	}
}

func TestCompileHTTPHeadersWithoutAccount(t *testing.T) {
	data := probeDraft(t, `[{"tag":"proxy","protocol":"http","settings":{"headers":{"X-Test":"yes"},"servers":[{"address":"example.test","port":80,"users":[]}]}}]`, "https://example.test/")
	cfg, err := compileSettings(data)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"address": "example.test", "port": float64(80), "headers": map[string]any{"X-Test": "yes"}}
	if !reflect.DeepEqual(cfg["outbounds"].([]map[string]any)[0]["settings"], want) {
		t.Fatal("无账号的 HTTP 出站应保留请求头")
	}
}

func TestCompilePreservesFlatAndAmbiguousOutbounds(t *testing.T) {
	for _, raw := range []string{
		`{"protocol":"vless","settings":{"address":"example.test","port":443,"reverse":{"tag":"bridge"}}}`,
		`{"protocol":"dns","settings":{"servers":["localhost"]}}`,
		`{"protocol":"vless","settings":{"vnext":[]}}`,
		`{"protocol":"vless","settings":{"vnext":[{"address":"example.test","port":80,"users":[{},{}]}]}}`,
		`{"protocol":"http","settings":{"servers":[{"address":"a.test"},{"address":"b.test"}]}}`,
		`{"protocol":"socks","settings":{"servers":[{"address":"example.test","port":80,"users":"bad"}]}}`,
		`{"protocol":"socks","settings":{"servers":[{"address":"example.test","port":80,"users":[{"pass":""}]}]}}`,
		`{"protocol":"vless","settings":{"vnext":[{"address":"example.test","port":80,"users":[{"address":"other.test"}]}]}}`,
		`{"protocol":"vless","settings":{"vnext":[{"address":"example.test","port":80,"users":[{"reverse":{"tag":"bridge"}}]}]}}`,
		`{"protocol":"http","settings":{"address":"other.test","servers":[{"address":"example.test","port":80}]}}`,
	} {
		var original map[string]any
		if err := json.Unmarshal([]byte(raw), &original); err != nil {
			t.Fatal(err)
		}
		original["tag"] = "proxy"
		b, _ := json.Marshal([]any{original})
		cfg, err := compileSettings(probeDraft(t, string(b), "https://example.test/"))
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(cfg["outbounds"].([]map[string]any)[0], original) {
			t.Fatal("不应改写已有扁平配置、无关协议或有歧义的设置")
		}
	}
}
