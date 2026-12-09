package engine

import (
	"context"
	"errors"
	"net"
	"os"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/tame-gg/lychee/native/netd/internal/nics"
)

func TestClassifyMissingInterfaceIsLinkDown(t *testing.T) {
	want := dialClass{rep: repNetUnreachable, retry: true, linkDown: true}
	for name, err := range map[string]error{
		"Linux connect on a vanished index":     &net.OpError{Op: "dial", Net: "tcp4", Err: os.NewSyscallError("connect", syscall.ENODEV)},
		"macOS IP_BOUND_IF on a vanished index": &net.OpError{Op: "dial", Net: "tcp4", Err: syscall.ENXIO},
	} {
		if got := classify(err); got != want {
			t.Errorf("%s: classify = %+v, want %+v", name, got, want)
		}
	}
}

// loopbackIndexes returns the loopback interface's index and an index that no
// interface has. Binding to the second is what a slot with a stale index does.
func loopbackIndexes(t *testing.T) (lo, gone int) {
	t.Helper()
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("binds sockets by interface index as on macOS and Linux")
	}
	ifs, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, ifc := range ifs {
		if ifc.Flags&net.FlagLoopback != 0 && lo == 0 {
			lo = ifc.Index
		}
		gone = max(gone, ifc.Index)
	}
	if lo == 0 {
		t.Skip("no loopback interface")
	}
	return lo, gone + 1000
}

// skipIfBindingNeedsPrivilege skips on Linux kernels older than 5.7, where an
// unprivileged process may not bind a socket to an interface at all.
func skipIfBindingNeedsPrivilege(t *testing.T, err error) {
	t.Helper()
	if errors.Is(err, syscall.EPERM) {
		t.Skipf("binding to an interface needs privilege here: %v", err)
	}
}

func listenLoopback(t *testing.T) (tcpPort int, udp net.PacketConn) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	udp, err = net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { udp.Close() })
	return ln.Addr().(*net.TCPAddr).Port, udp
}

// A replugged adapter that is back with a new index: once a rescan has seen
// it, its TCP flows, UDP flows and probes go through the new index.
func TestSocketsFollowANewIfindex(t *testing.T) {
	lo, gone := loopbackIndexes(t)
	port, udp := listenLoopback(t)
	s := NewScheduler([]nics.Nic{nicAt("usb0", "127.0.0.1", gone)})
	b := NewBalancer(s)
	b.ConnectTimeout = 2 * time.Second
	ctx := context.Background()

	c, sl, f, err := b.DialTCP(ctx, "127.0.0.1", port)
	if err == nil {
		c.Close()
		t.Skip("this system lets a socket bound to a missing interface connect, so the indexes cannot be told apart")
	}
	skipIfBindingNeedsPrivilege(t, err)

	s.Update([]nics.Nic{nicAt("usb0", "127.0.0.1", lo)})

	c, sl, f, err = b.DialTCP(ctx, "127.0.0.1", port)
	if err != nil {
		t.Fatalf("TCP flow after the index changed: %v", err)
	}
	c.Close()
	s.ReleaseFor(sl, f)

	pc, err := b.ListenUDP(ctx, Fam4)
	if err != nil {
		t.Fatalf("UDP flow after the index changed: %v", err)
	}
	defer pc.Close()
	if _, err := pc.WriteTo([]byte("x"), udp.LocalAddr()); err != nil {
		t.Fatalf("UDP send after the index changed: %v", err)
	}
	udp.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := udp.ReadFrom(make([]byte, 8)); err != nil {
		t.Fatalf("UDP datagram did not arrive: %v", err)
	}

	old := probeTargets[Fam4]
	defer func() { probeTargets[Fam4] = old }()
	probeTargets[Fam4] = []string{net.JoinHostPort("127.0.0.1", strconv.Itoa(port))}
	j, ok := probeJobFor(s, s.slots[0], Fam4)
	if !ok {
		t.Fatal("the slot must be probed at once")
	}
	if !probe(j.addr, j.f) {
		t.Fatal("probe after the index changed failed")
	}
}

// Before the next rescan gives the slot its new index, a flow sent to it
// fails over to another adapter instead of failing.
func TestDialOnAVanishedIndexFailsOver(t *testing.T) {
	lo, gone := loopbackIndexes(t)
	port, _ := listenLoopback(t)
	s := NewScheduler([]nics.Nic{nicAt("usb0", "127.0.0.1", gone), nicAt("eth0", "127.0.0.1", lo)})
	b := NewBalancer(s)
	b.ConnectTimeout = 2 * time.Second
	tether := slotNamed(t, s, "usb0")
	s.SetState(tether, Fam4, true)

	c, sl, _, err := b.DialTCP(context.Background(), "127.0.0.1", port)
	if err != nil {
		skipIfBindingNeedsPrivilege(t, err)
		t.Fatalf("the flow should have moved to eth0: %v", err)
	}
	c.Close()
	if sl.Name != "eth0" {
		t.Fatalf("flow went to %s, want eth0", sl.Name)
	}
	if st := statsNamed(t, s, "usb0"); st.Failed != 1 || st.Total != 1 {
		t.Fatalf("usb0 should have been tried once and sidelined: total=%d failed=%d", st.Total, st.Failed)
	}
	if !s.now().Before(tether.downUntil[Fam4]) {
		t.Fatal("usb0 should be cooling down")
	}
}
