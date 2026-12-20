package engine

import (
	"context"
	"fmt"
	"net/netip"
	"time"

	"independent-panel/internal/config"

	gprocess "github.com/shirou/gopsutil/v4/process"
)

type listener struct {
	network string
	address netip.AddrPort
}

type listeners map[listener]bool

func (ports listeners) has(network string, ip netip.Addr, port uint16) bool {
	if ports[listener{network, netip.AddrPortFrom(ip.Unmap(), port)}] {
		return true
	}
	// Go 在支持双栈的 Linux 上可能用 [::] 监听 0.0.0.0，不把回环或指定地址当作通配。
	return ip == netip.IPv4Unspecified() && ports[listener{network, netip.AddrPortFrom(netip.IPv6Unspecified(), port)}]
}

func (ports listeners) missing(inbounds []config.CompiledInbound) ([]string, bool) {
	var missing []string
	for _, in := range inbounds {
		ip, err := netip.ParseAddr(in.Listen)
		if err != nil || in.Port < 1 || in.Port > 65535 {
			return nil, false
		}
		var network string
		switch in.Stream.Network {
		case "tcp", "xhttp":
			network = "TCP"
		case "hysteria":
			network = "UDP"
		default:
			return nil, false
		}
		if !ports.has(network, ip, uint16(in.Port)) {
			missing = append(missing, fmt.Sprintf("%s/%d", network, in.Port))
		}
	}
	return missing, true
}

// CheckListeners 只核对实际核心子进程，采样前后均检查身份，读不到时返回未知。
func (e *Engine) CheckListeners(ctx context.Context, started time.Time, inbounds []config.CompiledInbound) ([]string, bool) {
	target, _ := e.metricTarget()
	if target == nil || !target.started.Equal(started) || len(inbounds) == 0 {
		return nil, false
	}
	parent := int32(target.cmd.Process.Pid)
	p, err := gprocess.NewProcessWithContext(ctx, target.corePID)
	if err != nil || !ownedProcess(ctx, p, parent) {
		return nil, false
	}
	ports, err := readListeners(ctx, target.corePID)
	if current, _ := e.metricTarget(); err != nil || current != target || !ownedProcess(ctx, p, parent) || ctx.Err() != nil {
		return nil, false
	}
	return ports.missing(inbounds)
}
