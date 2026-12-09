package engine

import (
	"net"
	"sync"
	"testing"
	"time"

	"github.com/tame-gg/lychee/native/netd/internal/nics"
)

func nic(name, ip string, w float64) nics.Nic {
	return nics.Nic{Name: name, IP: net.ParseIP(ip), Weight: w}
}

func countBy(picks []*Slot, name string) int {
	n := 0
	for _, p := range picks {
		if p.Name == name {
			n++
		}
	}
	return n
}

func acquireN(s *Scheduler, n int) []*Slot {
	out := make([]*Slot, n)
	for i := range out {
		out[i] = s.Acquire(nil)
	}
	return out
}

func TestEqualWeightsSpreadEvenly(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	p := acquireN(s, 6)
	if countBy(p, "A") != 3 || countBy(p, "B") != 3 {
		t.Fatalf("want 3/3, got A=%d B=%d", countBy(p, "A"), countBy(p, "B"))
	}
}

func TestWeightsSkew(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 3), nic("B", "10.0.0.2", 1)})
	p := acquireN(s, 8)
	if countBy(p, "A") != 6 || countBy(p, "B") != 2 {
		t.Fatalf("want 6/2, got A=%d B=%d", countBy(p, "A"), countBy(p, "B"))
	}
}

func TestReleaseFreesNic(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	first := s.Acquire(nil)
	s.Acquire(nil)
	s.Release(first)
	if got := s.Acquire(nil); got != first {
		t.Fatalf("want the released NIC %s, got %s", first.Name, got.Name)
	}
}

func TestFailCooldown(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	clock := time.Unix(1000, 0)
	s.now = func() time.Time { return clock }
	bad := s.Snapshot()[0]
	var badSlot *Slot
	for _, sl := range s.slots {
		if sl.Name == bad.Name {
			badSlot = sl
		}
	}
	s.Fail(badSlot, Fam4, 5*time.Second)
	for i := 0; i < 4; i++ {
		if s.Acquire(nil) == badSlot {
			t.Fatal("cooling-down NIC was picked")
		}
	}
	clock = clock.Add(6 * time.Second)
	seen := false
	for i := 0; i < 6; i++ {
		if s.Acquire(nil) == badSlot {
			seen = true
		}
	}
	if !seen {
		t.Fatal("NIC never came back after cooldown")
	}
}

func TestAllDownStillServes(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1)})
	s.Fail(s.slots[0], Fam4, time.Hour)
	if s.Acquire(nil) == nil {
		t.Fatal("total outage: all-NICs-down must still hand one out")
	}
}

func TestProbeStateTiers(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1), nic("C", "10.0.0.3", 1)})
	a, b, c := s.slots[0], s.slots[1], s.slots[2]
	s.SetState(a, Fam4, true)
	s.SetState(c, Fam4, false)

	for i := 0; i < 5; i++ {
		if got := s.Acquire(nil); got != a {
			t.Fatalf("flow %d went to %s, want the probed-up NIC", i, got.Name)
		}
	}
	s.SetState(a, Fam4, false)
	if got := s.Acquire(nil); got != b {
		t.Fatalf("want unprobed NIC over dead ones, got %s", got.Name)
	}
	s.SetState(b, Fam4, false)
	if s.Acquire(nil) == nil {
		t.Fatal("all-dead must still hand out a NIC")
	}
	s.SetState(c, Fam4, true)
	if got := s.Acquire(nil); got != c {
		t.Fatalf("recovered NIC should win, got %s", got.Name)
	}
}

func TestProbeAgainstLocalListener(t *testing.T) {
	needLoopbackAliases(t)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	old := probeTargets[Fam4]
	defer func() { probeTargets[Fam4] = old }()
	probeTargets[Fam4] = []string{ln.Addr().String()}

	s := NewScheduler([]nics.Nic{nic("A", "127.0.0.2", 1)})
	if !probe(s.slots[0].addr.Load(), Fam4) {
		t.Fatal("probe should pass against a reachable target")
	}
	ln.Close()
	if probe(s.slots[0].addr.Load(), Fam4) {
		t.Fatal("probe should fail once the target is gone")
	}
}

func TestIPv6OnlyGoesToNicsWithV6(t *testing.T) {
	n6 := nic("B", "10.0.0.2", 1)
	n6.IP6 = net.ParseIP("2001:db8::2")
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), n6})
	for i := 0; i < 4; i++ {
		if got := s.AcquireFor(Fam6, nil); got == nil || got.Name != "B" {
			t.Fatalf("v6 flow %d went to %v, want the only v6-capable NIC B", i, got)
		}
	}
	if got := s.AcquireFor(Fam4, nil); got == nil {
		t.Fatal("v4 flows must still work")
	}
	s2 := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1)})
	if s2.AcquireFor(Fam6, nil) != nil {
		t.Fatal("no v6-capable NIC: v6 flows must be refused so apps fall back to IPv4")
	}
}

func TestV6StateIsIndependentOfV4(t *testing.T) {
	n := nic("A", "10.0.0.1", 1)
	n.IP6 = net.ParseIP("2001:db8::1")
	m := nic("B", "10.0.0.2", 1)
	m.IP6 = net.ParseIP("2001:db8::2")
	s := NewScheduler([]nics.Nic{n, m})
	a, b := s.slots[0], s.slots[1]
	s.SetState(a, Fam4, true)
	s.SetState(b, Fam4, true)
	s.SetState(a, Fam6, false)
	s.SetState(b, Fam6, true)
	for i := 0; i < 4; i++ {
		got := s.AcquireFor(Fam6, nil)
		if got != b {
			t.Fatalf("v6 flow %d went to %s, want B", i, got.Name)
		}
		s.ReleaseFor(got, Fam6)
	}
	seen := map[string]bool{}
	for i := 0; i < 4; i++ {
		seen[s.AcquireFor(Fam4, nil).Name] = true
	}
	if !seen["A"] || !seen["B"] {
		t.Fatalf("v4 should still use both NICs, got %v", seen)
	}
}

func TestAutoWeightsArePerFamily(t *testing.T) {
	a := nic("A", "10.0.0.1", 1)
	a.IP6 = net.ParseIP("2001:db8::1")
	b := nic("B", "10.0.0.2", 1)
	b.IP6 = net.ParseIP("2001:db8::2")
	s := NewScheduler([]nics.Nic{a, b})
	s.SetAuto(true)
	sa, sb := s.slots[0], s.slots[1]
	const mbit = 125_000

	for i := 0; i < 3; i++ {
		sa.bytesIn[Fam4].Add(100 * mbit)
		sb.bytesIn[Fam4].Add(5 * mbit)
		sa.bytesIn[Fam6].Add(100 * mbit)
		sb.bytesIn[Fam6].Add(100 * mbit)
		s.Tick(time.Second)
	}
	if got := sb.weight[Fam4] / sa.weight[Fam4]; got > 0.06 {
		t.Fatalf("slow v4 path should be down-weighted to ~0.05, got ratio %.2f", got)
	}
	if got := sb.weight[Fam6] / sa.weight[Fam6]; got < 0.95 {
		t.Fatalf("fast v6 path must keep full weight, got ratio %.2f", got)
	}

	for i := 0; i < 20; i++ {
		s.Tick(time.Second)
	}
	if sb.peak[Fam6] < 90*mbit {
		t.Fatalf("idle NIC forgot its capacity: peak %.0f", sb.peak[Fam6])
	}
}

func TestPessimisticEstimateRecoversWhileIdle(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	s.SetAuto(true)
	sa, sb := s.slots[0], s.slots[1]
	const mbit = 125_000
	for i := 0; i < 3; i++ {
		sa.bytesIn[Fam4].Add(100 * mbit)
		sb.bytesIn[Fam4].Add(5 * mbit)
		s.Tick(time.Second)
	}
	if w := sb.weight[Fam4] / sa.weight[Fam4]; w > 0.06 {
		t.Fatalf("setup: B should be down-weighted, ratio %.2f", w)
	}
	for i := 0; i < 80; i++ {
		sa.bytesIn[Fam4].Add(100 * mbit)
		s.Tick(time.Second)
	}
	if w := sb.weight[Fam4] / sa.weight[Fam4]; w < 0.45 {
		t.Fatalf("idle NIC should drift back up to ~0.5 so it is re-measured, ratio %.2f", w)
	}
}

func TestV6CoverageDecidesWhetherIPv6IsBalanced(t *testing.T) {
	a := nic("A", "10.0.0.1", 1)
	a.IP6 = net.ParseIP("2001:db8::1")
	b := nic("B", "10.0.0.2", 1)
	s := NewScheduler([]nics.Nic{a, b})
	if s.V6CoversAll() {
		t.Fatal("B has no IPv6: IPv6 would funnel onto A, coverage must be partial")
	}
	if !s.V6Usable() {
		t.Fatal("A can carry IPv6")
	}
	b.IP6 = net.ParseIP("2001:db8::2")
	s.Update([]nics.Nic{a, b})
	if !s.V6CoversAll() {
		t.Fatal("every adapter has IPv6 now")
	}
	s.SetState(s.slots[1], Fam6, false)
	if s.V6CoversAll() {
		t.Fatal("a dead IPv6 path on B means partial coverage again")
	}
	only4 := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1)})
	if only4.V6CoversAll() || only4.V6Usable() {
		t.Fatal("no IPv6 anywhere: nothing to allow")
	}
}

func TestSkipSet(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	a, b := s.slots[0], s.slots[1]
	if got := s.Acquire(map[string]struct{}{a.key: {}}); got != b {
		t.Fatal("skip set not honoured")
	}
	if got := s.Acquire(map[string]struct{}{a.key: {}, b.key: {}}); got != nil {
		t.Fatal("want nil when everything is skipped")
	}
}

func TestUpdateAddsAndKeepsCounters(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1)})
	s.Acquire(nil)
	s.Update([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	snap := s.Snapshot()
	if len(snap) != 2 || snap[0].Total != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
}

func TestUpdateDropsVanishedWhenIdle(t *testing.T) {
	s := NewScheduler([]nics.Nic{nic("A", "10.0.0.1", 1), nic("B", "10.0.0.2", 1)})
	busy := s.Acquire(nil)
	s.Update(nil)
	if len(s.Snapshot()) != 1 {
		t.Fatalf("idle NIC should be dropped, busy one kept: %+v", s.Snapshot())
	}
	if s.Acquire(nil) != nil {
		t.Fatal("vanished NIC must not get new flows")
	}
	s.Release(busy)
	s.Update(nil)
	if len(s.Snapshot()) != 0 {
		t.Fatal("NIC should be dropped once idle")
	}
}

func nicAt(name, ip string, index int) nics.Nic {
	n := nic(name, ip, 1)
	n.Index = index
	return n
}

func slotNamed(t *testing.T, s *Scheduler, name string) *Slot {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sl := range s.slots {
		if sl.Name == name {
			return sl
		}
	}
	t.Fatalf("no slot %s", name)
	return nil
}

func statsNamed(t *testing.T, s *Scheduler, name string) SlotStats {
	t.Helper()
	for _, st := range s.Snapshot() {
		if st.Name == name {
			return st
		}
	}
	t.Fatalf("no slot %s in the snapshot", name)
	return SlotStats{}
}

func probeJobFor(s *Scheduler, sl *Slot, f Family) (probeJob, bool) {
	for _, j := range s.probeDue() {
		if j.sl == sl && j.f == f {
			return j, true
		}
	}
	return probeJob{}, false
}

// An adapter that comes back under its name with a new interface index (a
// USB tether replugged) must be dialled, probed and counted through the new
// index, and what was learned through the old one must not stick to it.
func TestUpdateFollowsANewIfindex(t *testing.T) {
	for _, tc := range []struct {
		name   string
		missed bool
	}{
		{"after a rescan that missed the adapter while a flow held its slot", true},
		{"between two rescans", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clock := time.Unix(1000, 0)
			s := NewScheduler([]nics.Nic{nicAt("usb0", "172.20.10.2", 3), nicAt("wlan0", "10.0.0.2", 4)})
			s.now = func() time.Time { return clock }
			tether := slotNamed(t, s, "usb0")
			flow := s.AcquireFor(Fam4, map[string]struct{}{"wlan0": {}})
			if flow != tether {
				t.Fatal("setup: the flow should hold the tether's slot")
			}
			s.SetState(tether, Fam4, false)
			s.Fail(tether, Fam4, time.Minute)
			s.mu.Lock()
			tether.linkRateIn, tether.linkRateOut, tether.linkPrimed = 1000, 1000, true
			s.mu.Unlock()

			if tc.missed {
				s.Update([]nics.Nic{nicAt("wlan0", "10.0.0.2", 4)})
				if got := slotNamed(t, s, "usb0"); got != tether || got.present {
					t.Fatal("setup: the busy slot should be kept, not present")
				}
			}
			s.Update([]nics.Nic{nicAt("usb0", "172.20.10.2", 9), nicAt("wlan0", "10.0.0.2", 4)})

			if got := slotNamed(t, s, "usb0"); got != tether {
				t.Fatal("the slot holding the flow must be kept, not replaced")
			}
			if got := tether.ifindex(); got != 9 {
				t.Fatalf("slot still bound to index %d, want the new index 9", got)
			}
			st := statsNamed(t, s, "usb0")
			if st.State != "checking" {
				t.Fatalf("state %q after the index changed, want checking", st.State)
			}
			if st.LinkIn != 0 || st.LinkOut != 0 || tether.linkPrimed {
				t.Fatalf("link counters of the old index kept: in=%v out=%v primed=%v", st.LinkIn, st.LinkOut, tether.linkPrimed)
			}
			if !tether.downUntil[Fam4].IsZero() {
				t.Fatal("the cooldown earned through the old index still applies")
			}
			if st.Total != 1 || st.Active != 1 {
				t.Fatalf("flow counters must survive: total=%d active=%d", st.Total, st.Active)
			}
			j, ok := probeJobFor(s, tether, Fam4)
			if !ok {
				t.Fatal("the slot must be probed again at once")
			}
			if j.addr.index != 9 {
				t.Fatalf("probe would use index %d, want 9", j.addr.index)
			}
			s.SetState(slotNamed(t, s, "wlan0"), Fam4, false)
			if got := s.AcquireFor(Fam4, nil); got != tether {
				t.Fatalf("an adapter being checked must win over one with no internet, got %s", got.Name)
			}
		})
	}
}

func TestUpdateWithTheSameIfindexKeepsState(t *testing.T) {
	s := NewScheduler([]nics.Nic{nicAt("usb0", "172.20.10.2", 3)})
	tether := s.slots[0]
	s.SetState(tether, Fam4, true)
	addr := tether.addr.Load()
	s.Update([]nics.Nic{nicAt("usb0", "172.20.10.2", 3)})
	if st := statsNamed(t, s, "usb0"); st.State != "up" {
		t.Fatalf("an unchanged adapter was reset to %q", st.State)
	}
	if tether.addr.Load() != addr {
		t.Fatal("an unchanged adapter must keep its published address")
	}
}

// fakeOctets stands in for the OS byte counters, by interface index.
type fakeOctets struct {
	mu     sync.Mutex
	in     map[int]uint64
	before func(idx int)
}

func (o *fakeOctets) read(idx int) (uint64, uint64, bool) {
	if o.before != nil {
		o.before(idx)
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	v, ok := o.in[idx]
	return v, v, ok
}

func (o *fakeOctets) set(idx int, v uint64) {
	o.mu.Lock()
	o.in[idx] = v
	o.mu.Unlock()
}

func (o *fakeOctets) remove(idx int) {
	o.mu.Lock()
	delete(o.in, idx)
	o.mu.Unlock()
}

func TestTickReadsCountersOfTheNewIfindex(t *testing.T) {
	o := &fakeOctets{in: map[int]uint64{3: 1_000}}
	s := NewScheduler([]nics.Nic{nicAt("usb0", "172.20.10.2", 3)})
	s.octets = o.read
	s.Tick(time.Second)
	o.set(3, 3_000)
	s.Tick(time.Second)
	if got := statsNamed(t, s, "usb0").LinkIn; got != 2_000 {
		t.Fatalf("setup: link rate %v, want 2000", got)
	}

	o.remove(3)
	o.set(9, 70_000)
	s.Update([]nics.Nic{nicAt("usb0", "172.20.10.2", 9)})
	s.Tick(time.Second)
	o.set(9, 75_000)
	s.Tick(time.Second)
	if got := statsNamed(t, s, "usb0").LinkIn; got != 5_000 {
		t.Fatalf("link rate %v after the index changed, want 5000 from the new index", got)
	}
}

// The counters are read without the scheduler's lock, so a rescan can move a
// slot to its new index between the read and its use. Those counters belong
// to the old interface and must not be taken as the new one's starting point,
// which would show a burst of traffic that never happened.
func TestTickDropsCountersReadBeforeAnIndexChange(t *testing.T) {
	o := &fakeOctets{in: map[int]uint64{3: 1_000, 9: 50_000_000}}
	s := NewScheduler([]nics.Nic{nicAt("usb0", "172.20.10.2", 3)})
	s.octets = o.read
	s.Tick(time.Second)

	// The rescan that finds the new index runs while the next tick is
	// reading index 3's counters.
	o.before = func(idx int) {
		if idx == 3 {
			o.before = nil
			s.Update([]nics.Nic{nicAt("usb0", "172.20.10.2", 9)})
		}
	}
	o.set(3, 1_500)
	s.Tick(time.Second)
	s.Tick(time.Second)
	if got := statsNamed(t, s, "usb0").LinkIn; got != 0 {
		t.Fatalf("link rate %v right after the index changed, want 0 until the new index has two samples", got)
	}
	o.set(9, 50_002_000)
	s.Tick(time.Second)
	if got := statsNamed(t, s, "usb0").LinkIn; got != 2_000 {
		t.Fatalf("link rate %v, want 2000 from the new index", got)
	}
}

// A probe that was started before the adapter's index or address changed
// tests an interface that is gone or a network that was left. Its result must
// not decide the new one's state.
func TestProbeResultForAnOldAddressIsDropped(t *testing.T) {
	v6 := func(n nics.Nic, ip string) nics.Nic { n.IP6 = net.ParseIP(ip); return n }
	for _, tc := range []struct {
		name    string
		next    nics.Nic
		dropped bool
	}{
		{"new index", v6(nicAt("usb0", "172.20.10.2", 9), "2001:db8::2"), true},
		{"new IPv4 address", v6(nicAt("usb0", "172.20.10.3", 3), "2001:db8::2"), true},
		{"only the IPv6 address changed", v6(nicAt("usb0", "172.20.10.2", 3), "2001:db8::3"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clock := time.Unix(1000, 0)
			s := NewScheduler([]nics.Nic{v6(nicAt("usb0", "172.20.10.2", 3), "2001:db8::2")})
			s.now = func() time.Time { return clock }
			tether := s.slots[0]
			j, ok := probeJobFor(s, tether, Fam4)
			if !ok {
				t.Fatal("setup: a new adapter is probed at once")
			}
			s.Update([]nics.Nic{tc.next})
			s.probed(j, false)
			tether.probing[Fam4].Store(false)

			st := statsNamed(t, s, "usb0")
			if tc.dropped {
				if st.State != "checking" {
					t.Fatalf("a probe of the old address set the state to %q", st.State)
				}
				j2, ok := probeJobFor(s, tether, Fam4)
				if !ok || j2.addr != tether.addr.Load() {
					t.Fatal("the new address must be probed at once")
				}
				s.probed(j2, true)
				if st := statsNamed(t, s, "usb0"); st.State != "up" {
					t.Fatalf("a probe of the current address must count, state %q", st.State)
				}
				return
			}
			if st.State != "no internet" {
				t.Fatalf("an IPv4 probe must count when only IPv6 changed, state %q", st.State)
			}
		})
	}
}
