package engine

import (
	"context"
	"net"
	"net/netip"
	"os"
	"reflect"
	"strconv"
	"syscall"
	"testing"
	"time"

	"independent-panel/internal/config"
)

func TestListenerOwnershipAndExit(t *testing.T) {
	e := &Engine{}
	defer e.Close()
	address := freeAddress(t)
	other, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	c := fakeCandidate(t, address, false, false)
	if err = e.Apply(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	p := e.process
	wanted := []config.CompiledInbound{
		{Listen: "127.0.0.1", Port: int(netip.MustParseAddrPort(address).Port()), Stream: config.StreamSettings{Network: "xhttp"}},
		{Listen: "127.0.0.1", Port: other.Addr().(*net.TCPAddr).Port, Stream: config.StreamSettings{Network: "tcp"}},
	}
	ctx := context.Background()
	if missing, ok := e.CheckListeners(ctx, p.started, wanted); !ok || len(missing) != 1 || missing[0] != "TCP/"+strconv.Itoa(wanted[1].Port) {
		t.Fatal("端口归属判断错误", missing, ok)
	}
	if _, ok := e.CheckListeners(ctx, p.started.Add(time.Second), wanted); ok {
		t.Fatal("误用其他实例")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, ok := e.CheckListeners(cancelled, p.started, wanted); ok {
		t.Fatal("取消不能视为已完成")
	}
	if err = syscall.Kill(int(p.corePID), syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		t.Fatal("核心没有退出")
	}
	s := e.Status()
	if !s.UnexpectedExit || s.Exit == nil || s.Exit.Supervisor || s.Exit.Signal != int(syscall.SIGKILL) || s.Exit.Code != -1 {
		t.Fatal("丢失核心退出信号", s.Exit)
	}
	if _, ok := e.CheckListeners(ctx, p.started, wanted); ok {
		t.Fatal("异常退出仍显示就绪")
	}
}

func TestListenerProtocolAndAddress(t *testing.T) {
	ports := listeners{{"TCP", netip.MustParseAddrPort("[::]:9443")}: true, {"UDP", netip.MustParseAddrPort("[::1]:9443")}: true}
	want := []config.CompiledInbound{
		{Listen: "0.0.0.0", Port: 9443, Stream: config.StreamSettings{Network: "tcp"}},
		{Listen: "::1", Port: 9443, Stream: config.StreamSettings{Network: "hysteria"}},
		{Listen: "127.0.0.1", Port: 9443, Stream: config.StreamSettings{Network: "hysteria"}},
		{Listen: "::1", Port: 9444, Stream: config.StreamSettings{Network: "xhttp"}},
	}
	if got, ok := ports.missing(want); !ok || !reflect.DeepEqual(got, []string{"UDP/9443", "TCP/9444"}) {
		t.Fatal(got, ok)
	}
	want[0].Stream.Network = "invalid"
	if _, ok := ports.missing(want); ok {
		t.Fatal("未知协议不能算作通过")
	}
}

func TestActualUDPListener(t *testing.T) {
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	ports, err := readListeners(context.Background(), int32(os.Getpid()))
	addr := netip.MustParseAddrPort(udp.LocalAddr().String())
	if err != nil || !ports.has("UDP", addr.Addr(), addr.Port()) {
		t.Fatal("未识别 UDP", err)
	}
}
