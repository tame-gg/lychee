package main

import (
	"strings"
	"sync"
	"time"

	"github.com/tame-gg/lychee/native/netd/internal/control"
	"github.com/tame-gg/lychee/native/netd/internal/engine"
	"github.com/tame-gg/lychee/native/netd/internal/logx"
	"github.com/tame-gg/lychee/native/netd/internal/nics"
	"github.com/tame-gg/lychee/native/netd/internal/tun"
)

type linkSampler struct {
	idx             int
	inPrev, outPrev uint64
	inRate, outRate float64
	primed          bool
}

type realEngine struct {
	mu        sync.Mutex
	sched     *engine.Scheduler
	bal       *engine.Balancer
	t         *tun.Tun
	excluded  map[string]bool
	overrides map[string]float64
	lastNics  []nics.Nic
	skipped   []nics.Skip
	discSeq   uint64
	discSig   string
	samplers  map[string]*linkSampler
	stop      chan struct{}
	lastTick  time.Time
	discover  func([]string, map[string]float64) ([]nics.Nic, []nics.Skip, error)
	octets    func(int) (uint64, uint64, bool)
	stale     func() []string
}

func newRealEngine() *realEngine {
	s := engine.NewScheduler(nil)
	s.SetAuto(true)
	b := engine.NewBalancer(s)
	b.SetV6Mode(engine.V6Auto)
	e := &realEngine{
		sched:     s,
		bal:       b,
		t:         tun.New(b),
		excluded:  map[string]bool{},
		overrides: map[string]float64{},
		samplers:  map[string]*linkSampler{},
		stop:      make(chan struct{}),
		discover:  nics.DiscoverNicsDetailed,
		octets:    nics.Octets,
		stale:     tun.CleanupStale,
	}
	return e
}

// start removes what an earlier helper left behind when it did not shut
// down, then runs the first discovery and starts the loops. serve calls it
// only once the single-instance lock is held, so no other helper can own the
// routes and rules the cleanup removes, and a running net-merge has already
// made the helper exit. The cleanup comes before discovery because on Linux
// a leftover default route in one of the helper's own tables would make its
// adapter look connected.
func (e *realEngine) start() {
	e.clearStale()
	e.rescan()
	go e.sched.RunProbes(e.stop)
	go e.rescanLoop()
	go e.tickLoop()
}

func (e *realEngine) warm() {
	if err := e.t.Warm(); err != nil {
		logx.Printf("warning: could not create the capture adapter at startup: %v\n", err)
	}
}

func (e *realEngine) close() {
	select {
	case <-e.stop:
	default:
		close(e.stop)
	}
	e.t.Close()
}

func (e *realEngine) rescanLoop() {
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-e.stop:
			return
		case <-t.C:
			e.rescan()
		}
	}
}

func (e *realEngine) tickLoop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	last := time.Now()
	for {
		select {
		case <-e.stop:
			return
		case now := <-t.C:
			dt := now.Sub(last)
			e.sched.Tick(dt)
			last = now
			e.sampleExcluded(dt)
		}
	}
}

func (e *realEngine) rescan() {
	e.mu.Lock()
	weights := make(map[string]float64, len(e.overrides))
	for k, v := range e.overrides {
		weights[k] = v
	}
	excl := make(map[string]bool, len(e.excluded))
	for k, v := range e.excluded {
		excl[k] = v
	}
	e.mu.Unlock()

	found, skipped, err := e.discover(nil, weights)
	if err != nil {
		return
	}
	var included []nics.Nic
	for _, n := range found {
		if !excl[n.Name] {
			included = append(included, n)
		}
	}
	e.sched.Update(included)

	sig := discoverySignature(found, skipped)
	e.mu.Lock()
	for name, w := range e.overrides {
		e.sched.SetWeightOverride(name, w)
	}
	e.lastNics = found
	e.skipped = skipped
	if sig != e.discSig {
		e.discSig = sig
		e.discSeq++
	}
	e.mu.Unlock()
}

func discoverySignature(found []nics.Nic, skipped []nics.Skip) string {
	var b strings.Builder
	for _, n := range found {
		b.WriteString(n.Name)
		b.WriteByte('|')
	}
	b.WriteByte('#')
	for _, s := range skipped {
		b.WriteString(s.Name)
		b.WriteByte('=')
		b.WriteString(s.Reason)
		b.WriteByte('|')
	}
	return b.String()
}

func (e *realEngine) sampleExcluded(dt time.Duration) {
	sec := dt.Seconds()
	e.mu.Lock()
	defer e.mu.Unlock()
	live := map[string]bool{}
	for _, n := range e.lastNics {
		if !e.excluded[n.Name] {
			continue
		}
		live[n.Name] = true
		s := e.samplers[n.Name]
		if s == nil {
			s = &linkSampler{idx: n.Index}
			e.samplers[n.Name] = s
		}
		s.idx = n.Index
		in, out, ok := e.octets(n.Index)
		if !ok {
			s.primed, s.inRate, s.outRate = false, 0, 0
			continue
		}
		if s.primed && sec > 0 && in >= s.inPrev && out >= s.outPrev {
			s.inRate = float64(in-s.inPrev) / sec
			s.outRate = float64(out-s.outPrev) / sec
		}
		s.inPrev, s.outPrev, s.primed = in, out, true
	}
	for name := range e.samplers {
		if !live[name] {
			delete(e.samplers, name)
		}
	}
}

func (e *realEngine) Snapshot() []engine.SlotStats {
	slots := e.sched.Snapshot()
	e.mu.Lock()
	defer e.mu.Unlock()
	inSched := map[string]bool{}
	for _, s := range slots {
		inSched[s.Name] = true
	}
	for _, n := range e.lastNics {
		if !e.excluded[n.Name] || inSched[n.Name] {
			continue
		}
		st := engine.SlotStats{Name: n.Name, State: "-", State6: "-", Present: true}
		if n.IP != nil {
			st.IP = n.IP.String()
		}
		if n.IP6 != nil {
			st.IP6 = n.IP6.String()
		}
		if s := e.samplers[n.Name]; s != nil {
			st.LinkIn, st.LinkOut = s.inRate, s.outRate
		}
		slots = append(slots, st)
	}
	return slots
}

func (e *realEngine) Adapters() []control.AdapterInfo {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]control.AdapterInfo, 0, len(e.lastNics))
	for _, n := range e.lastNics {
		a := control.AdapterInfo{Name: n.Name, Index: n.Index, Excluded: e.excluded[n.Name], WeightMode: "auto"}
		if n.IP != nil {
			a.IP = n.IP.String()
		}
		if n.IP6 != nil {
			a.IP6 = n.IP6.String()
		}
		a.Description = n.Desc
		if _, ok := e.overrides[n.Name]; ok {
			a.WeightMode = "manual"
		}
		out = append(out, a)
	}
	return out
}

func (e *realEngine) Skipped() []nics.Skip {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]nics.Skip(nil), e.skipped...)
}

func (e *realEngine) DiscoverySeq() uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.discSeq
}

func (e *realEngine) Excluded(name string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.excluded[name]
}

func (e *realEngine) WeightMode(name string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, ok := e.overrides[name]; ok {
		return "manual"
	}
	return "auto"
}

func (e *realEngine) On() error       { return e.t.On() }
func (e *realEngine) Off() error      { e.t.Off(); return nil }
func (e *realEngine) IsOn() bool      { return e.t.IsOn() }
func (e *realEngine) TunName() string { return e.t.Name() }

func (e *realEngine) SetV6Mode(m engine.V6Mode) { e.bal.SetV6Mode(m) }
func (e *realEngine) V6Mode() engine.V6Mode     { return e.bal.V6Mode() }
func (e *realEngine) V6Allowed() bool           { return e.bal.V6Allowed() }
func (e *realEngine) V6State() string           { return e.bal.V6State() }

func (e *realEngine) discoveredLocked(name string) bool {
	for _, n := range e.lastNics {
		if n.Name == name {
			return true
		}
	}
	return false
}

func (e *realEngine) knownLocked(name string) bool {
	if e.discoveredLocked(name) {
		return true
	}
	for _, s := range e.skipped {
		if s.Name == name {
			return true
		}
	}
	return false
}

func (e *realEngine) SetExcluded(name string, excluded bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.knownLocked(name) && !e.excluded[name] {
		return control.ErrUnknownAdapter
	}
	if excluded {
		e.excluded[name] = true
	} else {
		delete(e.excluded, name)
	}
	return nil
}

func (e *realEngine) SetWeight(name string, weight float64, auto bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, ok := e.overrides[name]; !ok && !e.discoveredLocked(name) && !e.sched.HasSlot(name) {
		return control.ErrUnknownAdapter
	}
	if auto {
		delete(e.overrides, name)
		e.sched.ClearWeightOverride(name)
		return nil
	}
	e.overrides[name] = weight
	e.sched.SetWeightOverride(name, weight)
	return nil
}

func (e *realEngine) Cleanup() error {
	e.clearStale()
	return nil
}

// clearStale runs tun.CleanupStale and logs each thing it removed or put
// back. Nothing is logged when there was nothing to clear.
func (e *realEngine) clearStale() {
	for _, line := range e.stale() {
		logx.Printf("cleanup: %s\n", line)
	}
}

var _ control.Engine = (*realEngine)(nil)
