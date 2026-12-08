package tun

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"

	"github.com/tame-gg/lychee/native/netd/internal/logx"
)

var policy struct {
	mu   sync.Mutex
	stop chan struct{}
}

const policyInterval = 3 * time.Second

func startPolicySync() error {
	stop := make(chan struct{})
	policy.mu.Lock()
	if policy.stop != nil {
		close(policy.stop)
	}
	policy.stop = stop
	policy.mu.Unlock()
	first := syncPolicy(stop)
	go func() {
		t := time.NewTicker(policyInterval)
		defer t.Stop()
		last := fmt.Sprint(first)
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				err := syncPolicy(stop)
				if msg := fmt.Sprint(err); msg != last {
					last = msg
					if err != nil {
						logx.Printf("warning: incoming connections may fail while merging: %v\n", err)
					}
				}
			}
		}
	}()
	return first
}

// clearPolicy stops the sync and removes every rule and route that is ours,
// including those a crashed helper left behind. It returns one line for each
// rule or route that is gone afterwards. The kernel is read again for that,
// because applyPolicy reports failed deletes only as one joined error.
func clearPolicy() []string {
	policy.mu.Lock()
	defer policy.mu.Unlock()
	if policy.stop != nil {
		close(policy.stop)
		policy.stop = nil
	}
	k, _ := readPolicy()
	if len(k.rules) == 0 && len(k.routes) == 0 {
		return nil
	}
	applyPolicy(nil, k.rules, nil, k.routes)
	left, _ := readPolicy()
	var removed []string
	for _, r := range k.rules {
		if !slices.Contains(left.rules, r) {
			removed = append(removed, "removed "+r.String())
		}
	}
	for _, r := range k.routes {
		if !slices.Contains(left.routes, r) {
			removed = append(removed, "removed "+r.String())
		}
	}
	return removed
}

// syncPolicy diffs the plan against the rules and routes in the kernel, not
// against a list kept in memory. A rule that another program removed (for
// example systemd-networkd, which drops foreign rules when it reconfigures a
// link) comes back on the next tick.
func syncPolicy(stop chan struct{}) error {
	adapters, err := policyAdapters()
	if err != nil {
		return err
	}
	policy.mu.Lock()
	defer policy.mu.Unlock()
	if policy.stop != stop {
		return nil
	}
	k, err := readPolicy()
	if err != nil {
		return err
	}
	var errs []error
	for _, v6 := range []bool{false, true} {
		if !k.noRules[v6] {
			continue
		}
		used := false
		for i := range adapters {
			if v6 {
				used = used || adapters[i].Gateway6.IsValid()
				adapters[i].Gateway6 = netip.Addr{}
			} else {
				used = used || adapters[i].Gateway4.IsValid()
				adapters[i].Gateway4 = netip.Addr{}
			}
		}
		if used {
			errs = append(errs, fmt.Errorf("this kernel has no %s policy routing", policyFamilyName(v6)))
		}
	}
	wantRules, wantRoutes, skipped := planPolicy(adapters, k.busy)
	for _, s := range skipped {
		errs = append(errs, fmt.Errorf("%s table %d is in use by another program", policyFamilyName(s.V6), s.Table))
	}
	addRules, delRules := diffPolicy(k.rules, wantRules)
	addRoutes, delRoutes := diffPolicy(k.routes, wantRoutes)
	if err := applyPolicy(addRules, delRules, addRoutes, delRoutes); err != nil {
		errs = append(errs, err)
	}
	return joinPolicyErrors(errs)
}

// policyAdapters lists every up adapter that has a default route in the main
// table, with that route's gateway and the adapter's addresses. This is wider
// than nics.DiscoverNics on purpose: an adapter that merging skips, such as a
// bridge that carries the wired connection, still accepts connections on its
// own address. Only the main table is read, so the copies in our own tables
// never count as an adapter's default route.
func policyAdapters() ([]policyAdapter, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	byIndex := map[int]*policyAdapter{}
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 || ifc.Name == tunName {
			continue
		}
		byIndex[ifc.Index] = &policyAdapter{Index: ifc.Index, Name: ifc.Name}
	}
	for _, v6 := range []bool{false, true} {
		routes, err := dumpNetlink(func() ([]netlink.Route, error) {
			return netlink.RouteListFiltered(netlinkFamily(v6), &netlink.Route{Table: unix.RT_TABLE_MAIN}, netlink.RT_FILTER_TABLE)
		})
		if err != nil {
			if v6 && errors.Is(err, unix.EAFNOSUPPORT) {
				continue
			}
			return nil, fmt.Errorf("list routes: %w", err)
		}
		metric := map[int]int{}
		for _, r := range routes {
			if !isDefaultRoute(r) || r.Type != unix.RTN_UNICAST {
				continue
			}
			hops := r.MultiPath
			if len(hops) == 0 {
				hops = []*netlink.NexthopInfo{{LinkIndex: r.LinkIndex, Gw: r.Gw, Flags: r.Flags, Via: r.Via}}
			}
			for _, nh := range hops {
				a := byIndex[nh.LinkIndex]
				if a == nil || nh.Via != nil {
					continue
				}
				if m, ok := metric[nh.LinkIndex]; ok && m <= r.Priority {
					continue
				}
				metric[nh.LinkIndex] = r.Priority
				gw := unspecifiedAddr(v6)
				if ip, ok := netip.AddrFromSlice(nh.Gw); ok {
					gw = ip.Unmap()
				}
				onLink := nh.Flags&int(netlink.FLAG_ONLINK) != 0
				if v6 {
					a.Gateway6, a.OnLink6 = gw, onLink
				} else {
					a.Gateway4, a.OnLink4 = gw, onLink
				}
			}
		}
	}
	addrs, err := dumpNetlink(func() ([]netlink.Addr, error) { return netlink.AddrList(nil, netlink.FAMILY_ALL) })
	if err != nil {
		return nil, fmt.Errorf("list addresses: %w", err)
	}
	for _, ad := range addrs {
		a := byIndex[ad.LinkIndex]
		if a == nil || ad.IPNet == nil || ad.Flags&unix.IFA_F_DADFAILED != 0 {
			continue
		}
		if ip, ok := netip.AddrFromSlice(ad.IP); ok {
			a.Addrs = append(a.Addrs, ip.Unmap())
		}
	}
	var out []policyAdapter
	for _, a := range byIndex {
		if a.Gateway4.IsValid() || a.Gateway6.IsValid() {
			out = append(out, *a)
		}
	}
	return out, nil
}

// policyKernel is what readPolicy found in the kernel.
type policyKernel struct {
	rules  []policyRule
	routes []policyRoute
	// busy holds the tables in our range that another program's rule or
	// route uses. The plan leaves them alone, so a route is never added
	// where that program's rule would pick it up.
	busy map[policySlot]bool
	// noRules marks a family whose rule dump failed with EAFNOSUPPORT: IPv6
	// is disabled, or the kernel was built without policy routing for that
	// family. Such a kernel puts every route of the family in main, whatever
	// table it names, so nothing may be planned for it.
	noRules map[bool]bool
}

// readPolicy returns the rules and routes in the kernel that are ours: rule
// 32700 from all to main with suppress_prefixlength 1, rule 32701 from one
// address to a table in our range, and the default routes that
// policyRouteOwned accepts. On an error it still returns what it read, so a
// cleanup can remove that much.
func readPolicy() (k policyKernel, err error) {
	k.busy, k.noRules = map[policySlot]bool{}, map[bool]bool{}
	var errs []error
	for _, v6 := range []bool{false, true} {
		fam := netlinkFamily(v6)
		list, e := dumpNetlink(func() ([]netlink.Rule, error) { return netlink.RuleList(fam) })
		switch {
		case errors.Is(e, unix.EAFNOSUPPORT):
			k.noRules[v6] = true
		case e != nil:
			errs = append(errs, fmt.Errorf("list %s rules: %w", policyFamilyName(v6), e))
		}
		tagged := slices.ContainsFunc(list, func(r netlink.Rule) bool { return r.Protocol != 0 })
		for _, r := range list {
			if pr, ok := ourRule(r, v6, tagged); ok {
				k.rules = append(k.rules, pr)
			} else if policyTableOwned(r.Table) {
				k.busy[policySlot{r.Table, v6}] = true
			}
		}
		rts, e := dumpNetlink(func() ([]netlink.Route, error) {
			return netlink.RouteListFiltered(fam, &netlink.Route{Table: unix.RT_TABLE_UNSPEC}, netlink.RT_FILTER_TABLE)
		})
		if e != nil && !(v6 && errors.Is(e, unix.EAFNOSUPPORT)) {
			errs = append(errs, fmt.Errorf("list %s routes: %w", policyFamilyName(v6), e))
		}
		for _, r := range rts {
			if pr, ok := ourRoute(r, v6); ok {
				k.routes = append(k.routes, pr)
			} else if policyTableOwned(r.Table) {
				k.busy[policySlot{r.Table, v6}] = true
			}
		}
	}
	return k, joinPolicyErrors(errs)
}

// ourRule accepts only rules of exactly the shape nlRule builds, with our
// protocol when the kernel reports one.
func ourRule(r netlink.Rule, v6, tagged bool) (policyRule, bool) {
	if !policyRuleProtoOwned(int(r.Protocol), tagged) ||
		r.Dst != nil || r.IifName != "" || r.OifName != "" || r.Mark != 0 || r.Mask != nil || r.Invert ||
		r.Goto >= 0 || r.Flow >= 0 || r.TunID != 0 || r.Tos != 0 || r.IPProto != 0 || r.Dport != nil || r.Sport != nil ||
		r.UIDRange != nil || r.SuppressIfgroup >= 0 {
		return policyRule{}, false
	}
	switch {
	case r.Priority == policyPrioMain && r.Table == rtTableMain && r.SuppressPrefixlen == 1 && r.Src == nil:
		return policyRule{Priority: policyPrioMain, V6: v6, Table: rtTableMain, Suppress: true}, true
	case r.Priority == policyPrioSource && policyTableOwned(r.Table) && r.Src != nil && r.SuppressPrefixlen < 0:
		ip, ok := netip.AddrFromSlice(r.Src.IP)
		bits, _ := r.Src.Mask.Size()
		if !ok {
			return policyRule{}, false
		}
		return policyRule{Priority: policyPrioSource, V6: v6, Src: netip.PrefixFrom(ip.Unmap(), bits), Table: r.Table}, true
	}
	return policyRule{}, false
}

func ourRoute(r netlink.Route, v6 bool) (policyRoute, bool) {
	unicastDefault := r.Type == unix.RTN_UNICAST && isDefaultRoute(r) && len(r.MultiPath) == 0
	if !policyRouteOwned(r.Table, r.LinkIndex, int(r.Protocol), unicastDefault) {
		return policyRoute{}, false
	}
	gw := unspecifiedAddr(v6)
	if ip, ok := netip.AddrFromSlice(r.Gw); ok {
		gw = ip.Unmap()
	}
	return policyRoute{
		Table:   r.Table,
		V6:      v6,
		Index:   r.LinkIndex,
		Gateway: gw,
		OnLink:  r.Flags&int(netlink.FLAG_ONLINK) != 0,
	}, true
}

// applyPolicy never leaves an address pointing at its table without the
// 32700 rule in front of it: without that rule, traffic from the address to
// the LAN would go through the gateway. So the 32700 rule is added first and
// deleted last, and a family whose 32700 rule could not be added gets no new
// routes or 32701 rules. A 32701 rule is only added once its table's route is
// in, and routes are added, never replaced, so a route another program put in
// the table after readPolicy looked is not overwritten. Stale rules and
// routes are deleted before new ones are added, so a delete can never remove
// the route that replaced it.
func applyPolicy(addRules, delRules []policyRule, addRoutes, delRoutes []policyRoute) error {
	var errs []error
	fail := func(what fmt.Stringer, verb string, err error) {
		errs = append(errs, fmt.Errorf("%s%s: %w", verb, what, err))
	}
	mainFailed := map[bool]bool{}
	for _, r := range addRules {
		if r.Priority == policyPrioMain {
			if err := netlink.RuleAdd(nlRule(r)); err != nil && !errors.Is(err, unix.EEXIST) {
				mainFailed[r.V6] = true
				fail(r, "add ", err)
			}
		}
	}
	for _, r := range delRules {
		if r.Priority != policyPrioMain {
			if err := netlink.RuleDel(nlRule(r)); err != nil && !gone(err) {
				fail(r, "delete ", err)
			}
		}
	}
	for _, r := range delRoutes {
		if err := netlink.RouteDel(nlRoute(r)); err != nil && !gone(err) {
			fail(r, "delete ", err)
		}
	}
	routeFailed := map[policySlot]bool{}
	for _, r := range addRoutes {
		slot := policySlot{r.Table, r.V6}
		if mainFailed[r.V6] {
			routeFailed[slot] = true
			continue
		}
		if err := netlink.RouteAdd(nlRoute(r)); err != nil {
			routeFailed[slot] = true
			fail(r, "add ", err)
		}
	}
	for _, r := range addRules {
		if r.Priority != policyPrioMain && !mainFailed[r.V6] && !routeFailed[policySlot{r.Table, r.V6}] {
			if err := netlink.RuleAdd(nlRule(r)); err != nil && !errors.Is(err, unix.EEXIST) {
				fail(r, "add ", err)
			}
		}
	}
	for _, r := range delRules {
		if r.Priority == policyPrioMain {
			if err := netlink.RuleDel(nlRule(r)); err != nil && !gone(err) {
				fail(r, "delete ", err)
			}
		}
	}
	return joinPolicyErrors(errs)
}

func nlRule(r policyRule) *netlink.Rule {
	nr := netlink.NewRule()
	nr.Priority = r.Priority
	nr.Family = netlinkFamily(r.V6)
	nr.Table = r.Table
	nr.Protocol = policyProto
	if r.Src.IsValid() {
		nr.Src = &net.IPNet{IP: r.Src.Addr().AsSlice(), Mask: net.CIDRMask(r.Src.Bits(), r.Src.Addr().BitLen())}
	}
	if r.Suppress {
		nr.SuppressPrefixlen = 1
	}
	return nr
}

func nlRoute(r policyRoute) *netlink.Route {
	rt := &netlink.Route{LinkIndex: r.Index, Table: r.Table, Dst: defaultDst(r.V6), Protocol: policyProto}
	if r.Gateway.IsUnspecified() {
		rt.Scope = netlink.SCOPE_LINK
	} else {
		rt.Gw = r.Gateway.AsSlice()
	}
	if r.OnLink {
		rt.Flags = int(netlink.FLAG_ONLINK)
	}
	return rt
}

func isDefaultRoute(r netlink.Route) bool {
	if r.Dst == nil {
		return true
	}
	ones, _ := r.Dst.Mask.Size()
	return ones == 0
}

func defaultDst(v6 bool) *net.IPNet {
	if v6 {
		return &net.IPNet{IP: net.IPv6zero, Mask: net.CIDRMask(0, 128)}
	}
	return &net.IPNet{IP: net.IPv4zero.To4(), Mask: net.CIDRMask(0, 32)}
}

func unspecifiedAddr(v6 bool) netip.Addr {
	if v6 {
		return netip.IPv6Unspecified()
	}
	return netip.IPv4Unspecified()
}

func netlinkFamily(v6 bool) int {
	if v6 {
		return netlink.FAMILY_V6
	}
	return netlink.FAMILY_V4
}

func gone(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ESRCH)
}

// dumpNetlink retries a dump that the kernel marked as interrupted, which
// happens when the table changed while it was being read.
func dumpNetlink[T any](list func() ([]T, error)) ([]T, error) {
	for try := 1; ; try++ {
		got, err := list()
		if !errors.Is(err, netlink.ErrDumpInterrupted) || try == 3 {
			return got, err
		}
	}
}
