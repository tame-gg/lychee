package tun

import (
	"cmp"
	"fmt"
	"net/netip"
	"slices"
	"strings"
)

// Linux routes a packet by its destination alone, so while the /1 capture
// routes sit in the main table, the reply to a connection accepted on an
// adapter's own address would leave through the TUN, and gVisor would reset
// it. Source-address policy rules keep those replies on their adapter:
//
//   - Rule 32700 looks up the main table but skips routes of /1 or shorter.
//     Longer routes, such as the LAN's and Docker's, still win; the capture
//     routes and the default routes fall through to the next rules.
//   - Each adapter's default route is copied into its own table, 52000+ifindex.
//   - Rule 32701 sends traffic from each of the adapter's addresses to that
//     table.
//
// Both rules sit just ahead of the main table's own rule (32766), so they
// only change lookups that no earlier rule has decided. Rules that other
// programs add at lower priorities keep their precedence: Tailscale's rule
// 5270 looks up its table 52, for example, so its subnet routes and exit node
// still win over the LAN routes in main.
//
// A socket that binds no address has no source when its route is chosen, so
// it matches no 32701 rule. It reaches the main table's /1 routes and gets
// 198.18.0.1 as its source, which matches none either, so capture does not
// change. The planner is pure and has no build tag, so its tests run on every
// OS; policy_linux.go applies the plan.

const (
	policyPrioMain   = 32700
	policyPrioSource = 32701
	policyTableBase  = 52000
	policyTableCount = 1 << 16
	rtTableMain      = 254

	// policyProto is the protocol ("l") that marks every rule and route this
	// helper adds (FRA_PROTOCOL, rtm_protocol). It is none of the values the
	// kernel's rtnetlink.h assigns. Removal only claims what carries it, so
	// another program's route in the same table range is never deleted.
	policyProto = 0x6c
)

// policyAdapter is an adapter with a default route in the main table.
// A zero gateway means the adapter has no default route for that family.
// The unspecified address means a default route with no gateway, as on a PPP
// link. OnLink copies the route's onlink flag.
type policyAdapter struct {
	Index    int
	Name     string
	Gateway4 netip.Addr
	Gateway6 netip.Addr
	OnLink4  bool
	OnLink6  bool
	Addrs    []netip.Addr
}

// policyRule is one ip rule. Suppress means suppress_prefixlength 1 and is
// set only on the 32700 rule, which has no Src.
type policyRule struct {
	Priority int
	V6       bool
	Src      netip.Prefix
	Table    int
	Suppress bool
}

// policyRoute is an adapter's default route, copied into the adapter's table.
type policyRoute struct {
	Table   int
	V6      bool
	Index   int
	Gateway netip.Addr
	OnLink  bool
}

// policySlot is one family's routing table. An IPv4 and an IPv6 table with
// the same number are separate tables.
type policySlot struct {
	Table int
	V6    bool
}

func policyTable(ifindex int) (int, bool) {
	if ifindex <= 0 || ifindex >= policyTableCount {
		return 0, false
	}
	return policyTableBase + ifindex, true
}

func policyTableOwned(table int) bool {
	return table >= policyTableBase && table < policyTableBase+policyTableCount
}

// planPolicy returns the rules and routes that keep each adapter's replies on
// that adapter. An adapter gets a table for a family only if it has a default
// route and at least one routable address in that family. A table that busy
// marks as used by another program is left alone, and skipped lists the
// slots that an adapter would otherwise have used. The 32700 rule is added
// for a family only if that family has a 32701 rule; on its own it changes
// nothing. If two adapters share an address, the lowest ifindex that gets a
// table keeps it. All results are sorted.
func planPolicy(adapters []policyAdapter, busy map[policySlot]bool) (rules []policyRule, routes []policyRoute, skipped []policySlot) {
	sorted := slices.SortedFunc(slices.Values(adapters), func(a, b policyAdapter) int {
		return cmp.Compare(a.Index, b.Index)
	})
	taken := map[netip.Addr]bool{}
	var main4, main6 bool
	for _, a := range sorted {
		table, ok := policyTable(a.Index)
		if !ok {
			continue
		}
		for _, v6 := range []bool{false, true} {
			gw, onLink := a.Gateway4, a.OnLink4
			if v6 {
				gw, onLink = a.Gateway6, a.OnLink6
			}
			gw = gw.Unmap().WithZone("")
			if !gw.IsValid() || gw.Is6() != v6 {
				continue
			}
			var srcs []policyRule
			for _, addr := range a.Addrs {
				addr = addr.Unmap().WithZone("")
				if addr.Is6() != v6 || !policyRoutable(addr) || taken[addr] {
					continue
				}
				taken[addr] = true
				srcs = append(srcs, policyRule{Priority: policyPrioSource, V6: v6, Src: netip.PrefixFrom(addr, addr.BitLen()), Table: table})
			}
			if len(srcs) == 0 {
				continue
			}
			if slot := (policySlot{table, v6}); busy[slot] {
				for _, r := range srcs {
					delete(taken, r.Src.Addr())
				}
				skipped = append(skipped, slot)
				continue
			}
			rules = append(rules, srcs...)
			routes = append(routes, policyRoute{Table: table, V6: v6, Index: a.Index, Gateway: gw, OnLink: onLink})
			if v6 {
				main6 = true
			} else {
				main4 = true
			}
		}
	}
	if main4 {
		rules = append(rules, policyRule{Priority: policyPrioMain, Table: rtTableMain, Suppress: true})
	}
	if main6 {
		rules = append(rules, policyRule{Priority: policyPrioMain, V6: true, Table: rtTableMain, Suppress: true})
	}
	slices.SortFunc(rules, comparePolicyRules)
	slices.SortFunc(routes, func(a, b policyRoute) int {
		return cmp.Or(cmp.Compare(a.Table, b.Table), compareBool(a.V6, b.V6))
	})
	return rules, routes, skipped
}

// policyRouteOwned reports whether a route in the kernel is one this helper
// adds: a unicast default route tagged policyProto, in the table that belongs
// to the adapter it leaves through. A route that fails any of these belongs
// to another program, even when its table is in our range.
func policyRouteOwned(table, ifindex, proto int, unicastDefault bool) bool {
	t, ok := policyTable(ifindex)
	return ok && t == table && proto == policyProto && unicastDefault
}

// policyRuleProtoOwned reports whether a rule's protocol is ours. Kernels
// before 4.17 drop FRA_PROTOCOL, so there every rule reads back as 0, ours
// included. tagged says that the kernel does report rule protocols, which
// newer kernels show by tagging their own default rules RTPROT_KERNEL; then
// only policyProto is ours.
func policyRuleProtoOwned(proto int, tagged bool) bool {
	return proto == policyProto || !tagged && proto == 0
}

// policyRoutable reports whether replies from addr can leave through a
// default route. Link-local addresses only reach on-link peers, which the
// main table's longer routes already cover.
func policyRoutable(addr netip.Addr) bool {
	return addr.IsValid() && !addr.IsUnspecified() && !addr.IsLoopback() &&
		!addr.IsMulticast() && !addr.IsLinkLocalUnicast()
}

// diffPolicy returns what to add to have to get want, and what to delete
// from it. Adds are unique. Deletes keep duplicates, so a rule or route that
// is present twice is deleted twice.
func diffPolicy[T comparable](have, want []T) (add, del []T) {
	present := map[T]bool{}
	for _, x := range have {
		present[x] = true
	}
	wanted := map[T]bool{}
	for _, x := range want {
		wanted[x] = true
		if !present[x] {
			add = append(add, x)
			present[x] = true
		}
	}
	for _, x := range have {
		if !wanted[x] {
			del = append(del, x)
		}
	}
	return add, del
}

// policyErrors keeps several failures on one line. The helper's log sink
// turns each line into its own log event, and only a line that starts with
// "warning:" is a warning, so errors.Join's newlines would split one warning
// into several.
type policyErrors []error

func (e policyErrors) Error() string {
	msgs := make([]string, len(e))
	for i, err := range e {
		msgs[i] = err.Error()
	}
	return strings.Join(msgs, "; ")
}

func (e policyErrors) Unwrap() []error { return e }

func joinPolicyErrors(errs []error) error {
	if len(errs) == 0 {
		return nil
	}
	return policyErrors(errs)
}

func comparePolicyRules(a, b policyRule) int {
	return cmp.Or(
		cmp.Compare(a.Priority, b.Priority),
		compareBool(a.V6, b.V6),
		cmp.Compare(a.Table, b.Table),
		a.Src.Addr().Compare(b.Src.Addr()),
		cmp.Compare(a.Src.Bits(), b.Src.Bits()),
	)
}

func compareBool(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return 1
	}
	return -1
}

func policyFamily(v6 bool) string {
	if v6 {
		return "-6"
	}
	return "-4"
}

func policyFamilyName(v6 bool) string {
	if v6 {
		return "IPv6"
	}
	return "IPv4"
}

func (r policyRule) String() string {
	from, table := "all", fmt.Sprint(r.Table)
	if r.Src.IsValid() {
		from = r.Src.Addr().String()
	}
	if r.Table == rtTableMain {
		table = "main"
	}
	s := fmt.Sprintf("ip %s rule pref %d from %s lookup %s", policyFamily(r.V6), r.Priority, from, table)
	if r.Suppress {
		s += " suppress_prefixlength 1"
	}
	return s
}

func (r policyRoute) String() string {
	s := fmt.Sprintf("ip %s route default", policyFamily(r.V6))
	if !r.Gateway.IsUnspecified() {
		s += " via " + r.Gateway.String()
	}
	s += fmt.Sprintf(" ifindex %d table %d", r.Index, r.Table)
	if r.OnLink {
		s += " onlink"
	}
	return s
}
