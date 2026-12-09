package control

import (
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestHelloRequired(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.send(map[string]any{"id": 1, "cmd": "status"})
	if errCode(c.mustFrame()) != "hello_required" {
		t.Fatal("want hello_required")
	}
	c.expectEOF()
}

func TestHelloTimeout(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	h.clk.waitForTimer(t, HelloTimeout)
	h.clk.Advance(HelloTimeout)
	if errCode(c.mustFrame()) != "hello_required" {
		t.Fatal("want hello_required after 5s")
	}
	c.expectEOF()
}

func TestHelloVersionMismatch(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.send(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{2}, "client": "lychee", "client_version": "0.2.0"}})
	resp := c.mustFrame()
	if errCode(resp) != "version_unsupported" {
		t.Fatalf("want version_unsupported, got %v", resp)
	}
	data, _ := resp["error"].(map[string]any)["data"].(map[string]any)
	sup, _ := data["supported"].([]any)
	if len(sup) != 1 || num(sup[0]) != 1 {
		t.Fatalf("want supported [1], got %v", data)
	}
	c.expectEOF()
}

func TestHelloPicksHighest(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.send(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{1, 7}, "client": "lychee", "client_version": "0.2.0"}})
	resp := c.mustFrame()
	result, _ := resp["result"].(map[string]any)
	if num(result["protocol"]) != 1 {
		t.Fatalf("want protocol 1, got %v", result)
	}
}

func TestHelloBadClientName(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.send(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{1}, "client": "a b", "client_version": "0.2.0"}})
	if errCode(c.mustFrame()) != "bad_request" {
		t.Fatal("want bad_request for bad client name")
	}
	c.expectEOF()
}

func TestHelloResultFields(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.send(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{1}, "client": "lychee", "client_version": "0.2.0"}})
	resp := c.mustFrame()
	r, _ := resp["result"].(map[string]any)
	for _, k := range []string{"protocol", "helper_version", "os", "arch", "pid", "instance", "session", "auth", "capabilities", "limits", "capture"} {
		if _, ok := r[k]; !ok {
			t.Fatalf("hello result missing %q: %v", k, r)
		}
	}
	inst, _ := r["instance"].(string)
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(inst) {
		t.Fatalf("instance not 32 hex chars: %q", inst)
	}
	lim, _ := r["limits"].(map[string]any)
	if num(lim["max_frame"]) != 65536 || num(lim["max_in_flight"]) != 16 || num(lim["grace_ms"]) != 10000 {
		t.Fatalf("limits mismatch: %v", lim)
	}
}

func TestStateEventAfterHello(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.send(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{1}, "client": "lychee", "client_version": "0.2.0"}})
	c.mustFrame()
	ev := c.mustFrame()
	if ev["event"] != "state" || num(ev["seq"]) != 1 {
		t.Fatalf("want state event seq 1, got %v", ev)
	}
}

func TestSecondHelloInvalidState(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.hello()
	c.send(map[string]any{"id": 2, "cmd": "hello", "args": map[string]any{"protocol": []int{1}, "client": "lychee", "client_version": "0.2.0"}})
	if errCode(c.mustFrame()) != "invalid_state" {
		t.Fatal("want invalid_state for second hello")
	}
	c.send(map[string]any{"id": 3, "cmd": "status"})
	if ok, _ := c.mustFrame()["ok"].(bool); !ok {
		t.Fatal("session should continue after second hello")
	}
}

func TestBusy(t *testing.T) {
	h := startHarness(t, nil)
	c1 := h.dial()
	c1.hello()
	c2 := h.dial()
	c2.send(map[string]any{"id": 1, "cmd": "hello", "args": map[string]any{"protocol": []int{1}, "client": "lychee", "client_version": "0.2.0"}})
	resp := c2.mustFrame()
	if errCode(resp) != "busy" {
		t.Fatalf("want busy, got %v", resp)
	}
	data, _ := resp["error"].(map[string]any)["data"].(map[string]any)
	if num(data["session_pid"]) != 4242 {
		t.Fatalf("want session_pid 4242, got %v", data)
	}
	c2.expectEOF()
	c1.send(map[string]any{"id": 2, "cmd": "status"})
	if ok, _ := c1.mustFrame()["ok"].(bool); !ok {
		t.Fatal("first session should be unaffected")
	}
}

func TestPendingConnectionCap(t *testing.T) {
	h := startHarness(t, nil)
	for i := 0; i < 4; i++ {
		h.dial()
	}
	h.settle()
	c5 := h.dial()
	c5.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	b := make([]byte, 1)
	if _, err := c5.conn.Read(b); err == nil {
		t.Fatal("5th pending connection should be closed without bytes")
	}
}

func TestGraceExitsHelper(t *testing.T) {
	h := startHarness(t, func(c *Config, e *fakeEngine) { e.addKnown("Wi-Fi") })
	c := h.dial()
	c.hello()
	c.conn.Close()
	h.clk.waitForTimer(t, GracePeriod)
	h.clk.Advance(GracePeriod)
	h.waitExit()
	if h.eng.offCalls == 0 {
		t.Fatal("engine Off should be called on shutdown")
	}
}

func TestGracePreservesState(t *testing.T) {
	h := startHarness(t, func(c *Config, e *fakeEngine) { e.present("Wi-Fi", "Ethernet") })
	c := h.dial()
	inst1 := c.hello()["result"].(map[string]any)["instance"]
	c.send(map[string]any{"id": 2, "cmd": "on"})
	drainResponses(c, 2)
	c.send(map[string]any{"id": 3, "cmd": "exclude", "args": map[string]any{"adapter": "Wi-Fi"}})
	drainResponses(c, 3)
	c.conn.Close()
	h.clk.waitForTimer(t, GracePeriod)
	h.clk.Advance(9 * time.Second)
	h.settle()
	c2 := h.dial()
	resp := c2.hello()
	r := resp["result"].(map[string]any)
	if r["instance"] != inst1 {
		t.Fatalf("instance changed across grace: %v vs %v", r["instance"], inst1)
	}
	if num(r["session"]) != 2 {
		t.Fatalf("want session 2, got %v", r["session"])
	}
	c2.send(map[string]any{"id": 2, "cmd": "status"})
	st := responseResult(c2, 2)
	if st["state"] != "on" {
		t.Fatalf("state not preserved across grace, got %v", st["state"])
	}
}

func TestGraceRestartsAfterFailedHello(t *testing.T) {
	h := startHarness(t, nil)
	c := h.dial()
	c.hello()
	c.conn.Close()
	h.clk.waitForTimer(t, GracePeriod)
	h.clk.Advance(8 * time.Second)
	h.settle()
	bad := h.dial()
	bad.send(map[string]any{"id": 1, "cmd": "status"})
	bad.expectEOF()
	// The first grace timer is now 2 s from firing; this is the restarted one.
	h.clk.waitForTimer(t, GracePeriod)
	h.clk.Advance(8 * time.Second)
	h.settle()
	select {
	case <-h.exited:
		t.Fatal("grace should have restarted, helper exited too early")
	default:
	}
	h.clk.Advance(3 * time.Second)
	h.waitExit()
}

// TestGraceAfterFirstClientLeavesBeforeHello covers a client that connects
// and goes before its hello completes when no session has ever existed. Its
// arrival cancels the startup timer, so the grace period has to take over,
// restarting in full whenever another connection comes and goes the same
// way. Without that the helper would never exit.
func TestGraceAfterFirstClientLeavesBeforeHello(t *testing.T) {
	logs := &lockedLog{}
	h := startHarness(t, func(c *Config, _ *fakeEngine) { c.Stderr = logs })
	first := h.dial()
	first.conn.Close()
	h.clk.waitForTimer(t, GracePeriod)
	h.clk.Advance(8 * time.Second)
	h.settle()

	second := h.dial()
	second.send(map[string]any{"id": 1, "cmd": "status"})
	if errCode(second.mustFrame()) != "hello_required" {
		t.Fatal("want hello_required")
	}
	second.expectEOF()
	// The first grace timer is now 2 s from firing; this is the restarted one.
	h.clk.waitForTimer(t, GracePeriod)
	h.clk.Advance(8 * time.Second)
	h.settle()
	select {
	case <-h.exited:
		t.Fatal("grace should have restarted, helper exited too early")
	default:
	}
	h.clk.Advance(2 * time.Second)
	h.waitExit()
	if h.eng.offCalls == 0 {
		t.Fatal("engine Off should be called on shutdown")
	}
	if !strings.Contains(logs.String(), "client gone") {
		t.Fatalf("want the grace period's \"client gone\" line, got:\n%s", logs.String())
	}
}

// TestArrivalCancelsGrace covers a client that connects while the grace
// timer runs, before or after a session existed, and has not said hello
// when the timer would have fired: Lychee reconnecting late in the grace
// period, or starting again after a crash. The connection's arrival cancels
// the timer, so the helper is still there to take the hello. The hello would
// cancel it as well, but only once it arrives.
func TestArrivalCancelsGrace(t *testing.T) {
	for _, tc := range []struct {
		name  string
		leave func(h *harness)
	}{
		{"no session yet", func(h *harness) { h.dial().conn.Close() }},
		{"after a session", func(h *harness) {
			c := h.dial()
			c.hello()
			c.conn.Close()
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := startHarness(t, nil)
			tc.leave(h)
			h.clk.waitForTimer(t, GracePeriod)
			h.clk.Advance(8 * time.Second)
			h.settle()

			c := h.dial()
			// The connection's hello timer is set once its arrival has been
			// sent to the server loop; the settle lets the loop take it.
			h.clk.waitForTimer(t, HelloTimeout)
			h.settle()
			// Past the first timer's deadline, before the hello timeout.
			h.clk.Advance(3 * time.Second)
			h.settle()
			select {
			case <-h.exited:
				t.Fatal("the grace timer fired while a new connection was about to say hello")
			default:
			}
			c.hello()
			c.send(map[string]any{"id": 2, "cmd": "status"})
			if ok, _ := responseByID(c, 2)["ok"].(bool); !ok {
				t.Fatal("the new session does not answer status")
			}
		})
	}
}

func TestStartupTimeout(t *testing.T) {
	h := startHarness(t, nil)
	h.clk.waitForTimer(t, StartupTimeout)
	h.clk.Advance(StartupTimeout)
	h.waitExit()
}

func TestQuit(t *testing.T) {
	h := startHarness(t, func(c *Config, e *fakeEngine) { e.addKnown("Wi-Fi") })
	c := h.dial()
	c.hello()
	c.send(map[string]any{"id": 2, "cmd": "quit"})
	resp := responseByID(c, 2)
	if ok, _ := resp["ok"].(bool); !ok {
		t.Fatalf("quit should succeed, got %v", resp)
	}
	c.expectEOF()
	h.waitExit()
	if h.eng.offCalls == 0 {
		t.Fatal("engine Off should be called on quit")
	}
}

func drainResponses(c *client, id int64) {
	c.t.Helper()
	for {
		m := c.mustFrame()
		if _, isEvent := m["event"]; isEvent {
			continue
		}
		if num(m["id"]) == id {
			return
		}
	}
}

func responseByID(c *client, id int64) map[string]any {
	c.t.Helper()
	for {
		m := c.mustFrame()
		if _, isEvent := m["event"]; isEvent {
			continue
		}
		if num(m["id"]) == id {
			return m
		}
	}
}

func responseResult(c *client, id int64) map[string]any {
	r, _ := responseByID(c, id)["result"].(map[string]any)
	return r
}

func TestSignalIsQuit(t *testing.T) {
	h := startHarness(t, func(c *Config, e *fakeEngine) { e.present("Wi-Fi") })
	c := h.dial()
	c.hello()
	h.srv.Shutdown()
	h.waitExit()
	if h.eng.offCalls == 0 {
		t.Fatal("shutdown via signal should tear the engine down")
	}
}
