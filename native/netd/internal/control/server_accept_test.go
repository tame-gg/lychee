package control

import (
	"bufio"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// scriptedListener returns the queued errors from Accept first, then the
// connections it is given, then net.ErrClosed once it is closed. It records
// when each Accept call starts.
type scriptedListener struct {
	errs   chan error
	conns  chan net.Conn
	closed chan struct{}
	once   sync.Once

	mu    sync.Mutex
	calls []time.Time
}

func newScriptedListener(errs ...error) *scriptedListener {
	l := &scriptedListener{
		errs:   make(chan error, len(errs)),
		conns:  make(chan net.Conn),
		closed: make(chan struct{}),
	}
	for _, err := range errs {
		l.errs <- err
	}
	return l
}

func (l *scriptedListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	l.calls = append(l.calls, time.Now())
	l.mu.Unlock()
	select {
	case err := <-l.errs:
		return nil, err
	default:
	}
	select {
	case nc := <-l.conns:
		return nc, nil
	case <-l.closed:
		return nil, &net.OpError{Op: "accept", Net: "scripted", Err: net.ErrClosed}
	}
}

func (l *scriptedListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *scriptedListener) Addr() net.Addr { return scriptedAddr{} }

func (l *scriptedListener) callTimes() []time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]time.Time(nil), l.calls...)
}

type scriptedAddr struct{}

func (scriptedAddr) Network() string { return "scripted" }
func (scriptedAddr) String() string  { return "scripted" }

// lockedLog is a stderr sink that the accept goroutine and the test can use
// at the same time.
type lockedLog struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func TestAcceptLoopRetriesAfterError(t *testing.T) {
	ln := newScriptedListener(errors.New("transient failure"))
	logs := &lockedLog{}
	startHarness(t, func(cfg *Config, _ *fakeEngine) {
		cfg.Listener.Close()
		cfg.Listener = ln
		cfg.Stderr = logs
	})

	srvSide, cliSide := net.Pipe()
	t.Cleanup(func() { cliSide.Close() })
	select {
	case ln.conns <- srvSide:
	case <-time.After(3 * time.Second):
		t.Fatal("the accept loop stopped calling Accept after an error")
	}
	c := &client{t: t, conn: cliSide, r: bufio.NewReader(cliSide)}
	c.hello()

	if got := logs.String(); !strings.Contains(got, "accept failed: transient failure") {
		t.Fatalf("the accept error was not logged; stderr:\n%s", got)
	}
}

func TestAcceptLoopBacksOff(t *testing.T) {
	ln := newScriptedListener(errors.New("one"), errors.New("two"), errors.New("three"))
	srv := New(Config{Listener: ln, Clock: newFakeClock(), Engine: newFakeEngine()})
	exited := make(chan struct{})
	go func() {
		srv.acceptLoop()
		close(exited)
	}()
	t.Cleanup(func() {
		ln.Close()
		<-exited
	})

	deadline := time.Now().Add(5 * time.Second)
	for len(ln.callTimes()) < 4 {
		if time.Now().After(deadline) {
			t.Fatalf("Accept was called %d times after three errors, want 4", len(ln.callTimes()))
		}
		time.Sleep(5 * time.Millisecond)
	}
	calls := ln.callTimes()
	// The pauses after the three errors are 50, 100 and 200 ms.
	if got := calls[3].Sub(calls[0]); got < 350*time.Millisecond {
		t.Fatalf("three failed accepts were retried within %v, want at least 350ms of backoff", got)
	}
}

func TestAcceptLoopStopsWhenListenerCloses(t *testing.T) {
	ln := newScriptedListener()
	srv := New(Config{Listener: ln, Clock: newFakeClock(), Engine: newFakeEngine()})
	exited := make(chan struct{})
	go func() {
		srv.acceptLoop()
		close(exited)
	}()
	ln.Close()
	select {
	case <-exited:
	case <-time.After(3 * time.Second):
		t.Fatal("the accept loop kept running after the listener closed")
	}
	if n := len(ln.callTimes()); n != 1 {
		t.Fatalf("Accept was called %d times, want 1", n)
	}
}

// rejectedConn marks a connection that TestPeersRejectedWhileSessionChanges
// has its PeerCheck refuse.
type rejectedConn struct{ net.Conn }

// TestPeersRejectedWhileSessionChanges refuses peers while a subscribed
// session is up, being dropped and being replaced. handleConn logs each
// refusal on the connection's own goroutine, which must leave the session to
// runLoop. Under -race this catches a log line that touches the session
// directly; without -race such a line can also crash the helper with a nil
// session or a send on its closed queue.
func TestPeersRejectedWhileSessionChanges(t *testing.T) {
	ln := newScriptedListener()
	logs := &lockedLog{}
	h := startHarness(t, func(cfg *Config, _ *fakeEngine) {
		cfg.Listener.Close()
		cfg.Listener = ln
		cfg.Stderr = logs
		cfg.PeerCheck = func(nc net.Conn) (PeerInfo, error) {
			if _, ok := nc.(rejectedConn); ok {
				return PeerInfo{UID: 0, PID: 1}, errors.New("uid=0 pid=1 not authorized")
			}
			return PeerInfo{UID: 1000, PID: 4242}, nil
		}
	})
	accept := func(nc net.Conn) bool {
		select {
		case ln.conns <- nc:
			return true
		case <-time.After(3 * time.Second):
			t.Error("the accept loop stopped taking connections")
			return false
		}
	}

	const rounds, rejectsPerRound = 5, 8
	var c *client
	for round := 1; round <= rounds; round++ {
		c = pipeSession(t, accept)
		c.send(map[string]any{"id": 2, "cmd": "subscribe", "args": map[string]any{"interval_ms": 250}})
		if ok, _ := responseByID(c, 2)["ok"].(bool); !ok {
			t.Fatal("subscribe failed")
		}
		if round == rounds {
			break
		}
		drained := make(chan struct{})
		go func(r *bufio.Reader) {
			io.Copy(io.Discard, r)
			close(drained)
		}(c.r)

		rejected := make(chan struct{})
		go func() {
			defer close(rejected)
			for i := 0; i < rejectsPerRound; i++ {
				srvSide, cliSide := net.Pipe()
				cliSide.Close()
				if !accept(rejectedConn{srvSide}) {
					return
				}
			}
		}()
		h.clk.Advance(250 * time.Millisecond)
		c.conn.Close()
		<-rejected
		<-drained
		if t.Failed() {
			return
		}
	}

	c.send(map[string]any{"id": 3, "cmd": "status"})
	if ok, _ := responseByID(c, 3)["ok"].(bool); !ok {
		t.Fatal("the last session does not answer status")
	}
	if got := logs.String(); !strings.Contains(got, "peer rejected: uid=0 pid=1 not authorized") {
		t.Fatalf("no refusal was logged; stderr:\n%s", got)
	}
}

// pipeSession hands the server one end of a new pipe and says hello on the
// other until the server takes it as the session. It tries again while the
// server answers busy, because it has not dropped the session before yet, or
// closes the pipe unread, because refused peers still hold every slot for a
// connection awaiting hello. It returns the client after the hello response
// and the first state event.
func pipeSession(t *testing.T, accept func(net.Conn) bool) *client {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		srvSide, cliSide := net.Pipe()
		t.Cleanup(func() { cliSide.Close() })
		if !accept(srvSide) {
			t.FailNow()
		}
		c := &client{t: t, conn: cliSide, r: bufio.NewReader(cliSide)}
		hello := c.frame(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{1}, "client": "lychee", "client_version": "0.2.0"}})
		if _, err := cliSide.Write(hello); err == nil {
			resp := c.mustFrame()
			if ok, _ := resp["ok"].(bool); ok {
				if st := c.mustFrame(); st["event"] != "state" {
					t.Fatalf("expected a state event after hello, got %v", st)
				}
				return c
			}
			if errCode(resp) != "busy" {
				t.Fatalf("hello failed: %v", resp)
			}
		} else if !errors.Is(err, io.ErrClosedPipe) {
			t.Fatal(err)
		}
		if time.Now().After(deadline) {
			t.Fatal("the server did not take a new session within 3s")
		}
		cliSide.Close()
		time.Sleep(5 * time.Millisecond)
	}
}
