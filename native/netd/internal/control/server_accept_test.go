package control

import (
	"bufio"
	"errors"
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
