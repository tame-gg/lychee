package control

import (
	"sync"
	"testing"
	"time"
)

type fakeTimer struct {
	deadline time.Time
	ch       chan time.Time
}

type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeTimer
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Unix(1_760_000_000, 0)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) After(d time.Duration) <-chan time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	ch := make(chan time.Time, 1)
	if d <= 0 {
		ch <- c.now
		return ch
	}
	c.timers = append(c.timers, &fakeTimer{deadline: c.now.Add(d), ch: ch})
	return ch
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	var fire, keep []*fakeTimer
	for _, t := range c.timers {
		if !t.deadline.After(c.now) {
			fire = append(fire, t)
		} else {
			keep = append(keep, t)
		}
	}
	c.timers = keep
	c.mu.Unlock()
	for _, t := range fire {
		t.ch <- c.now
	}
}

// waitForTimer blocks until a timer due d after the current fake time is
// pending. Server goroutines register their timers in no fixed order, so a
// test that advances the clock first can fire nothing. Matching the duration
// rather than counting timers picks out the one the test means. It fails the
// test after 3 s of real time instead of hanging.
func (c *fakeClock) waitForTimer(t testing.TB, d time.Duration) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !c.hasTimer(d) {
		if time.Now().After(deadline) {
			t.Fatalf("no timer due in %v was registered within 3s", d)
		}
		time.Sleep(time.Millisecond)
	}
}

func (c *fakeClock) hasTimer(d time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, t := range c.timers {
		if t.deadline.Sub(c.now) == d {
			return true
		}
	}
	return false
}
