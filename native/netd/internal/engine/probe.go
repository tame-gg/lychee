package engine

import (
	"net"
	"time"

	"github.com/tame-gg/lychee/native/netd/internal/nics"
)

var probeTargets = [2][]string{
	Fam4: {"1.1.1.1:443", "8.8.8.8:443"},
	Fam6: {"[2606:4700:4700::1111]:443", "[2001:4860:4860::8888]:443"},
}

const (
	probeTimeout   = 2 * time.Second
	probeEveryUp   = 15 * time.Second
	probeEveryDown = 4 * time.Second
)

func probe(a *slotAddr, f Family) bool {
	ip := a.ip(f)
	if ip == nil {
		return false
	}
	network := "tcp4"
	if f == Fam6 {
		network = "tcp6"
	}
	for _, t := range probeTargets[f] {
		d := net.Dialer{LocalAddr: &net.TCPAddr{IP: ip}, Control: nics.ForceEgress(a.index, f == Fam6), Timeout: probeTimeout}
		if c, err := d.Dial(network, t); err == nil {
			c.Close()
			return true
		}
	}
	return false
}

// probeJob is one probe of one family of a slot, from the address and
// interface index the slot had when the probe was started.
type probeJob struct {
	sl   *Slot
	f    Family
	addr *slotAddr
}

func (s *Scheduler) RunProbes(stop <-chan struct{}) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		for _, j := range s.probeDue() {
			go func() {
				defer j.sl.probing[j.f].Store(false)
				s.probed(j, probe(j.addr, j.f))
			}()
		}
	}
}

func (s *Scheduler) probeDue() []probeJob {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	var due []probeJob
	for _, sl := range s.slots {
		if !sl.present {
			continue
		}
		a := sl.addr.Load()
		for _, f := range []Family{Fam4, Fam6} {
			if a.ip(f) == nil || sl.probing[f].Load() {
				continue
			}
			every := probeEveryUp
			switch sl.state[f] {
			case stateUnknown:
				every = 0
			case stateDown:
				every = probeEveryDown
			}
			if now.Sub(sl.lastProbe[f]) >= every {
				sl.lastProbe[f] = now
				sl.probing[f].Store(true)
				due = append(due, probeJob{sl, f, a})
			}
		}
	}
	return due
}

// probed records the result of j. A result for an address or interface index
// that the slot no longer has for that family is dropped: Update has already
// set the family back to checking, and probeDue probes what the slot has now
// on its next pass. Applying it would let a probe of an interface that is gone
// mark the new one as having no internet, or a probe of the old network mark
// the new one as up.
func (s *Scheduler) probed(j probeJob, up bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if a := j.sl.addr.Load(); a.index != j.addr.index || !a.ip(j.f).Equal(j.addr.ip(j.f)) {
		return
	}
	setState(j.sl, j.f, up)
}
