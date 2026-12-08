package tun

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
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

// clearPolicy stops the sync and removes every rule and route that matches
// ours, including those a crashed helper left behind.
func clearPolicy() {
	policy.mu.Lock()
	defer policy.mu.Unlock()
	if policy.stop != nil {
		close(policy.stop)
		policy.stop = nil
	}
	rules, routes, _ := readPolicy()
	applyPolicy(nil, rules, nil, routes)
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
	wantRules, wantRoutes := planPolicy(adapters)
	policy.mu.Lock()
	defer policy.mu.Unlock()
	if policy.stop != stop {
		return nil
	}
	haveRules, haveRoutes, err := readPolicy()
	if err != nil {
		return err
	}
	addRules, delRules := diffPolicy(haveRules, wantRules)
	addRoutes, delRoutes := diffPolicy(haveRoutes, wantRoutes)
	return applyPolicy(addRules, delRules, addRoutes, delRoutes)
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

// readPolicy returns the rules and routes in the kernel that match ours:
// rule 32700 from all to main with suppress_prefixlength 1, rule 32701 from
// one address to a table in our range, and any default route in our range.
// On an error it still returns what it read, so a cleanup can remove that
// much.
func readPolicy() (rules []policyRule, routes []policyRoute, err error) {
	var errs []error
	for _, v6 := range []bool{false, true} {
		fam := netlinkFamily(v6)
		list, e := dumpNetlink(func() ([]netlink.Rule, error) { return netlink.RuleList(fam) })
		if e != nil && !(v6 && errors.Is(e, unix.EAFNOSUPPORT)) {
			errs = append(errs, fmt.Errorf("list rules: %w", e))
		}
		for _, r := range list {
			if pr, ok := ourRule(r, v6); ok {
				rules = append(rules, pr)
			}
		}
		rts, e := dumpNetlink(func() ([]netlink.Route, error) {
			return netlink.RouteListFiltered(fam, &netlink.Route{Table: unix.RT_TABLE_UNSPEC}, netlink.RT_FILTER_TABLE)
		})
		if e != nil && !(v6 && errors.Is(e, unix.EAFNOSUPPORT)) {
			errs = append(errs, fmt.Errorf("list routes: %w", e))
		}
		for _, r := range rts {
			if pr, ok := ourRoute(r, v6); ok {
				routes = append(routes, pr)
			}
		}
	}
	return rules, routes, errors.Join(errs...)
}

func ourRule(r netlink.Rule, v6 bool) (policyRule, bool) {
	if r.Dst != nil || r.IifName != "" || r.OifName != "" || r.Mark != 0 || r.Mask != nil || r.Invert ||
		r.Goto >= 0 || r.TunID != 0 || r.Tos != 0 || r.IPProto != 0 || r.Dport != nil || r.Sport != nil ||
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
	if !policyTableOwned(r.Table) || !isDefaultRoute(r) {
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
// 32701 rules. Stale rules and routes are deleted before new ones are added,
// so a delete can never remove the route that replaced it.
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
	for _, r := range addRoutes {
		if err := netlink.RouteReplace(nlRoute(r)); err != nil {
			fail(r, "add ", err)
		}
	}
	for _, r := range addRules {
		if r.Priority != policyPrioMain && !mainFailed[r.V6] {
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
	return errors.Join(errs...)
}

func nlRule(r policyRule) *netlink.Rule {
	nr := netlink.NewRule()
	nr.Priority = r.Priority
	nr.Family = netlinkFamily(r.V6)
	nr.Table = r.Table
	if r.Src.IsValid() {
		nr.Src = &net.IPNet{IP: r.Src.Addr().AsSlice(), Mask: net.CIDRMask(r.Src.Bits(), r.Src.Addr().BitLen())}
	}
	if r.Suppress {
		nr.SuppressPrefixlen = 1
	}
	return nr
}

func nlRoute(r policyRoute) *netlink.Route {
	rt := &netlink.Route{LinkIndex: r.Index, Table: r.Table, Dst: defaultDst(r.V6)}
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
