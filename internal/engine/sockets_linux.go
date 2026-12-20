package engine

import (
	"context"
	"independent-panel/internal/i18n"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"syscall"

	gnet "github.com/shirou/gopsutil/v4/net"
)

func coreSockets(ctx context.Context, pid int32) ([]gnet.ConnectionStat, error) {
	// gopsutil空inode分支可能吞掉权限错误，先验证本次PID的fd可读。
	root := filepath.Join("/proc", strconv.Itoa(int(pid)), "fd")
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if _, err := os.Readlink(filepath.Join(root, entry.Name())); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
	}
	connections, err := gnet.ConnectionsPidWithoutUidsWithContext(ctx, "inet", pid)
	if err != nil {
		return nil, err
	}
	return connections, ctx.Err()
}

func readSockets(ctx context.Context, pid int32) (int, int, error) {
	connections, err := coreSockets(ctx, pid)
	if err != nil {
		return 0, 0, err
	}
	// 自有运行核心必有活动入站；无任何IP记录不能证明成功读取了空集合。
	if len(connections) == 0 {
		return 0, 0, i18n.New("无法确认核心网络套接字", "Cannot confirm the core's network sockets")
	}
	tcp, udp := socketCounts(connections, pid)
	return tcp, udp, ctx.Err()
}

func readListeners(ctx context.Context, pid int32) (listeners, error) {
	rows, err := coreSockets(ctx, pid)
	if err != nil {
		return nil, err
	}
	ports := listeners{}
	for _, row := range rows {
		if row.Pid != pid || (row.Family != syscall.AF_INET && row.Family != syscall.AF_INET6) {
			continue
		}
		var network string
		switch {
		case row.Type == syscall.SOCK_STREAM && row.Status == "LISTEN":
			network = "TCP"
		case row.Type == syscall.SOCK_DGRAM && row.Raddr.Port == 0:
			network = "UDP"
		default:
			continue
		}
		ip, err := netip.ParseAddr(row.Laddr.IP)
		if err != nil {
			return nil, err
		}
		ports[listener{network, netip.AddrPortFrom(ip.Unmap(), uint16(row.Laddr.Port))}] = true
	}
	return ports, nil
}
