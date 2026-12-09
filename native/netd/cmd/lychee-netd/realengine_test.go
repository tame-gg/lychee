package main

import (
	"bytes"
	"errors"
	"net"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/tame-gg/lychee/native/netd/internal/control"
	"github.com/tame-gg/lychee/native/netd/internal/engine"
	"github.com/tame-gg/lychee/native/netd/internal/logx"
	"github.com/tame-gg/lychee/native/netd/internal/nics"
)

type fakeNet struct {
	nics     []nics.Nic
	skipped  []nics.Skip
	err      error
	counters map[int][2]uint64
	weights  map[string]float64
	during   func()
}

func (f *fakeNet) discover(include []string, weights map[string]float64) ([]nics.Nic, []nics.Skip, error) {
	f.weights = weights
	if f.during != nil {
		f.during()
	}
	if f.err != nil {
		return nil, nil, f.err
	}
	out := make([]nics.Nic, 0, len(f.nics))
	for _, n := range f.nics {
		n.Weight = 1
		if w, ok := weights[n.Name]; ok {
			n.Weight = w
		}
		out = append(out, n)
	}
	return out, append([]nics.Skip(nil), f.skipped...), nil
}

func (f *fakeNet) octets(idx int) (uint64, uint64, bool) {
	c, ok := f.counters[idx]
	return c[0], c[1], ok
}

// newTestEngine returns an engine that discovers f's adapters and reads f's
// counters. Its stale cleanup finds nothing; tests that need one replace it.
func newTestEngine(f *fakeNet) *realEngine {
	if f.counters == nil {
		f.counters = map[int][2]uint64{}
	}
	e := newRealEngine()
	e.discover = f.discover
	e.octets = f.octets
	e.stale = func() []string { return nil }
	return e
}

// captureLog sends logx output to a buffer until the test ends.
func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	logx.SetOutput(&buf)
	t.Cleanup(func() { logx.SetOutput(os.Stdout) })
	return &buf
}

func testNic(name string, idx int, ip string) nics.Nic {
	return nics.Nic{Name: name, Index: idx, IP: net.ParseIP(ip).To4()}
}

func schedSlot(e *realEngine, name string) (engine.SlotStats, bool) {
	for _, s := range e.sched.Snapshot() {
		if s.Name == name {
			return s, true
		}
	}
	return engine.SlotStats{}, false
}

func statsFor(t *testing.T, e *realEngine, name string) engine.SlotStats {
	t.Helper()
	var found []engine.SlotStats
	for _, s := range e.Snapshot() {
		if s.Name == name {
			found = append(found, s)
		}
	}
	if len(found) != 1 {
		t.Fatalf("Snapshot lists %s %d times", name, len(found))
	}
	return found[0]
}

func TestRescanDropsExcludedAdapterButKeepsItsStats(t *testing.T) {
	f := &fakeNet{nics: []nics.Nic{testNic("eth0", 101, "10.0.0.1"), testNic("wlan0", 102, "10.0.1.1")}}
	e := newTestEngine(f)
	e.rescan()
	if !e.sched.HasSlot("eth0") || !e.sched.HasSlot("wlan0") {
		t.Fatal("first rescan did not add both adapters to the scheduler")
	}

	if err := e.SetExcluded("wlan0", true); err != nil {
		t.Fatal(err)
	}
	e.rescan()
	if e.sched.HasSlot("wlan0") {
		t.Fatal("excluded adapter is still in the scheduler after a rescan")
	}
	if !e.sched.HasSlot("eth0") {
		t.Fatal("included adapter left the scheduler")
	}

	sample := func(in, out uint64, dt time.Duration) engine.SlotStats {
		t.Helper()
		f.counters[102] = [2]uint64{in, out}
		e.sampleExcluded(dt)
		return statsFor(t, e, "wlan0")
	}
	st := sample(1000, 500, time.Second)
	if !st.Present || st.IP != "10.0.1.1" || st.LinkIn != 0 || st.LinkOut != 0 {
		t.Fatalf("after one sample: %+v", st)
	}
	if st = sample(100, 50, time.Second); st.LinkIn != 0 || st.LinkOut != 0 {
		t.Fatalf("a counter that went backwards gave a rate: %+v", st)
	}
	if st = sample(1100, 550, time.Second); st.LinkIn != 1000 || st.LinkOut != 500 {
		t.Fatalf("rate after the counter restarted: %+v", st)
	}
	if st = sample(7100, 2550, 2*time.Second); st.LinkIn != 3000 || st.LinkOut != 1000 {
		t.Fatalf("rate over a two-second tick: %+v", st)
	}
	delete(f.counters, 102)
	e.sampleExcluded(time.Second)
	if st = statsFor(t, e, "wlan0"); !st.Present || st.LinkIn != 0 || st.LinkOut != 0 {
		t.Fatalf("unreadable counters kept a rate: %+v", st)
	}

	if err := e.SetExcluded("wlan0", false); err != nil {
		t.Fatal(err)
	}
	e.rescan()
	e.sampleExcluded(time.Second)
	if !e.sched.HasSlot("wlan0") {
		t.Fatal("included adapter did not rejoin the scheduler")
	}
	if len(e.samplers) != 0 {
		t.Fatalf("samplers kept for included adapters: %v", e.samplers)
	}
	statsFor(t, e, "wlan0")
}

func TestWeightOverrideSurvivesAdapterVanishing(t *testing.T) {
	eth0, wlan0 := testNic("eth0", 101, "10.0.0.1"), testNic("wlan0", 102, "10.0.1.1")
	f := &fakeNet{nics: []nics.Nic{eth0, wlan0}}
	e := newTestEngine(f)
	e.rescan()
	if err := e.SetWeight("wlan0", 3, false); err != nil {
		t.Fatal(err)
	}

	f.nics = []nics.Nic{eth0}
	e.rescan()
	if e.sched.HasSlot("wlan0") {
		t.Fatal("vanished adapter is still in the scheduler")
	}
	if got := e.WeightMode("wlan0"); got != "manual" {
		t.Fatalf("weight mode of a vanished adapter = %q", got)
	}
	if err := e.SetWeight("wlan0", 4, false); err != nil {
		t.Fatalf("changing the override of a vanished adapter: %v", err)
	}

	f.nics = []nics.Nic{eth0, wlan0}
	e.rescan()
	if !reflect.DeepEqual(f.weights, map[string]float64{"wlan0": 4}) {
		t.Fatalf("discovery got weights %v", f.weights)
	}
	e.sched.Tick(time.Second)
	if s, ok := schedSlot(e, "wlan0"); !ok || s.Weight != 4 {
		t.Fatalf("returning adapter lost its manual weight: %+v", s)
	}
	if s, _ := schedSlot(e, "eth0"); s.Weight != 1 {
		t.Fatalf("automatic adapter weight = %v", s.Weight)
	}

	f.nics = []nics.Nic{eth0}
	e.rescan()
	if err := e.SetWeight("wlan0", 0, true); err != nil {
		t.Fatalf("returning a vanished adapter to auto: %v", err)
	}
	if err := e.SetWeight("wlan0", 0, true); !errors.Is(err, control.ErrUnknownAdapter) {
		t.Fatalf("auto on a vanished adapter without an override: %v", err)
	}
	f.nics = []nics.Nic{eth0, wlan0}
	e.rescan()
	e.sched.Tick(time.Second)
	if s, _ := schedSlot(e, "wlan0"); s.Weight != 1 || e.WeightMode("wlan0") != "auto" {
		t.Fatalf("adapter returned with a cleared override: weight %v, mode %s", s.Weight, e.WeightMode("wlan0"))
	}
}

func TestRescanAppliesTheCurrentOverrides(t *testing.T) {
	f := &fakeNet{nics: []nics.Nic{testNic("eth0", 101, "10.0.0.1"), testNic("wlan0", 102, "10.0.1.1")}}
	e := newTestEngine(f)
	e.rescan()
	if err := e.SetWeight("wlan0", 3, false); err != nil {
		t.Fatal(err)
	}
	f.during = func() {
		if err := e.SetWeight("wlan0", 0, true); err != nil {
			t.Error(err)
		}
	}
	e.rescan()
	e.sched.Tick(time.Second)
	if s, _ := schedSlot(e, "wlan0"); s.Weight != 1 {
		t.Fatalf("a rescan restored an override removed while it ran: weight %v", s.Weight)
	}
}

func TestDiscoverySeqFollowsNamesAndReasons(t *testing.T) {
	f := &fakeNet{nics: []nics.Nic{testNic("eth0", 101, "10.0.0.1")}}
	e := newTestEngine(f)
	steps := []struct {
		name   string
		change func()
		seq    uint64
	}{
		{"first discovery", func() {}, 1},
		{"same result", func() {}, 1},
		{"new address", func() { f.nics = []nics.Nic{testNic("eth0", 101, "10.0.0.9")} }, 1},
		{"new skip", func() { f.skipped = []nics.Skip{{Name: "tun0", Reason: "looks like a virtual/VPN adapter (name)"}} }, 2},
		{"new reason", func() { f.skipped = []nics.Skip{{Name: "tun0", Reason: "no usable IP address"}} }, 3},
		{"same again", func() {}, 3},
		{"new adapter", func() { f.nics = append(f.nics, testNic("wlan0", 102, "10.0.1.1")) }, 4},
		{"discovery error", func() { f.err = errors.New("netlink: permission denied") }, 4},
		{"recovered", func() { f.err = nil }, 4},
		{"adapter gone", func() { f.nics = f.nics[:1] }, 5},
	}
	for _, s := range steps {
		s.change()
		e.rescan()
		if got := e.DiscoverySeq(); got != s.seq {
			t.Fatalf("%s: discovery_seq = %d, want %d", s.name, got, s.seq)
		}
	}
	f.err = errors.New("netlink: permission denied")
	e.rescan()
	if got := len(e.Adapters()); got != 1 {
		t.Fatalf("a failed discovery replaced the last result: %d adapters", got)
	}
}

func TestSetExcluded(t *testing.T) {
	f := &fakeNet{
		nics:    []nics.Nic{testNic("eth0", 101, "10.0.0.1")},
		skipped: []nics.Skip{{Name: "tailscale0", Reason: "looks like a virtual/VPN adapter (name)"}},
	}
	e := newTestEngine(f)
	e.rescan()

	for _, excluded := range []bool{true, false} {
		if err := e.SetExcluded("ghost", excluded); !errors.Is(err, control.ErrUnknownAdapter) {
			t.Fatalf("SetExcluded(ghost, %v) = %v", excluded, err)
		}
	}
	if err := e.SetExcluded("tailscale0", true); err != nil {
		t.Fatalf("excluding a skipped adapter: %v", err)
	}
	for range 2 {
		if err := e.SetExcluded("eth0", true); err != nil {
			t.Fatalf("excluding a discovered adapter: %v", err)
		}
	}

	f.nics = nil
	e.rescan()
	if err := e.SetExcluded("eth0", false); err != nil {
		t.Fatalf("including a vanished excluded adapter: %v", err)
	}
	if e.Excluded("eth0") {
		t.Fatal("include left the name excluded")
	}
	if err := e.SetExcluded("eth0", true); !errors.Is(err, control.ErrUnknownAdapter) {
		t.Fatalf("excluding an absent adapter in advance: %v", err)
	}
	if err := e.SetExcluded("eth0", false); !errors.Is(err, control.ErrUnknownAdapter) {
		t.Fatalf("including an absent adapter that is not excluded: %v", err)
	}
}

func TestSetWeightOnExcludedAdapter(t *testing.T) {
	f := &fakeNet{
		nics:    []nics.Nic{testNic("eth0", 101, "10.0.0.1"), testNic("wlan0", 102, "10.0.1.1")},
		skipped: []nics.Skip{{Name: "tailscale0", Reason: "looks like a virtual/VPN adapter (name)"}},
	}
	e := newTestEngine(f)
	e.rescan()
	if err := e.SetExcluded("wlan0", true); err != nil {
		t.Fatal(err)
	}
	e.rescan()
	if e.sched.HasSlot("wlan0") {
		t.Fatal("excluded adapter is still in the scheduler")
	}

	if err := e.SetWeight("wlan0", 2.5, false); err != nil {
		t.Fatalf("set_weight on an excluded adapter: %v", err)
	}
	if got := e.WeightMode("wlan0"); got != "manual" {
		t.Fatalf("weight mode = %q", got)
	}
	for _, a := range e.Adapters() {
		if a.Name == "wlan0" && (!a.Excluded || a.WeightMode != "manual") {
			t.Fatalf("list_adapters row: %+v", a)
		}
	}

	if err := e.SetExcluded("wlan0", false); err != nil {
		t.Fatal(err)
	}
	e.rescan()
	e.sched.Tick(time.Second)
	if s, ok := schedSlot(e, "wlan0"); !ok || s.Weight != 2.5 {
		t.Fatalf("weight after include: %+v", s)
	}

	for _, name := range []string{"ghost", "tailscale0"} {
		if err := e.SetWeight(name, 2, false); !errors.Is(err, control.ErrUnknownAdapter) {
			t.Fatalf("SetWeight(%s) = %v", name, err)
		}
		if err := e.SetWeight(name, 0, true); !errors.Is(err, control.ErrUnknownAdapter) {
			t.Fatalf("SetWeight(%s, auto) = %v", name, err)
		}
	}
	if err := e.SetWeight("eth0", 0, true); err != nil {
		t.Fatalf("auto on an automatic adapter: %v", err)
	}
}

func TestAdaptersCarryDescription(t *testing.T) {
	wifi := testNic("en0", 4, "192.168.1.23")
	wifi.IP6 = net.ParseIP("2001:db8:1::23")
	wifi.Desc = "Wi-Fi"
	f := &fakeNet{nics: []nics.Nic{wifi, testNic("en7", 9, "10.42.0.5")}}
	e := newTestEngine(f)
	e.rescan()
	got := e.Adapters()
	want := []control.AdapterInfo{
		{Name: "en0", Index: 4, IP: "192.168.1.23", IP6: "2001:db8:1::23", WeightMode: "auto", Description: "Wi-Fi"},
		{Name: "en7", Index: 9, IP: "10.42.0.5", WeightMode: "auto"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Adapters() = %+v, want %+v", got, want)
	}
}

func TestStartClearsStaleBeforeDiscovery(t *testing.T) {
	logged := captureLog(t)
	var calls []string
	f := &fakeNet{during: func() { calls = append(calls, "discover") }}
	e := newTestEngine(f)
	e.stale = func() []string {
		calls = append(calls, "stale")
		return []string{
			"removed ip -4 rule pref 32700 from all lookup main suppress_prefixlength 1",
			"removed ip -4 route default via 192.168.1.1 ifindex 2 table 52002",
		}
	}
	// The fake discovers no adapters, so the probe loop has nothing to probe.
	e.start()
	got := append([]string(nil), calls...)
	e.close()
	if want := []string{"stale", "discover"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("start ran %q, want %q", got, want)
	}
	want := "cleanup: removed ip -4 rule pref 32700 from all lookup main suppress_prefixlength 1\n" +
		"cleanup: removed ip -4 route default via 192.168.1.1 ifindex 2 table 52002\n"
	if logged.String() != want {
		t.Fatalf("log = %q, want %q", logged.String(), want)
	}
}

func TestCleanupLogsWhatItRemoved(t *testing.T) {
	logged := captureLog(t)
	e := newTestEngine(&fakeNet{})
	calls := 0
	found := []string{"restored weakhostsend=enabled forwarding=disabled on adapter 12 (ipv4)"}
	e.stale = func() []string {
		calls++
		return found
	}
	if err := e.Cleanup(); err != nil {
		t.Fatal(err)
	}
	if want := "cleanup: " + found[0] + "\n"; calls != 1 || logged.String() != want {
		t.Fatalf("cleanup ran %d times and logged %q, want once and %q", calls, logged.String(), want)
	}

	found = nil
	logged.Reset()
	if err := e.Cleanup(); err != nil {
		t.Fatal(err)
	}
	if calls != 2 || logged.Len() != 0 {
		t.Fatalf("a cleanup with nothing to clear ran %d times in all and logged %q", calls, logged.String())
	}
}
