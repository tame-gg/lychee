package tun

import (
	"net"
	"net/netip"
	"testing"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
)

// A sync with nothing to change must change nothing, so what nlRule and
// nlRoute send has to read back through ourRule and ourRoute as the same
// plan entry. The kernel reports the fields they set, plus the route type
// RouteAdd sends (RTN_UNICAST). No root is needed: nothing here talks to the
// kernel.

func TestPolicyNetlinkRoundTrip(t *testing.T) {
	adapters := append(twoAdapters(),
		policyAdapter{Index: 7, Name: "ppp0", Gateway4: netip.IPv4Unspecified(), Addrs: addrs("100.64.3.9")},
		policyAdapter{Index: 8, Name: "eth1", Gateway4: ip("203.0.113.1"), OnLink4: true, Addrs: addrs("203.0.113.77")},
	)
	rules, routes, _ := planPolicy(adapters, nil)
	for _, r := range rules {
		nr := nlRule(r)
		if int(nr.Protocol) != policyProto {
			t.Errorf("rule %v: protocol %d", r, nr.Protocol)
		}
		for _, tagged := range []bool{true, false} {
			if got, ok := ourRule(*nr, r.V6, tagged); !ok || got != r {
				t.Errorf("rule %v (tagged %v) read back as %v, %v", r, tagged, got, ok)
			}
		}
	}
	for _, r := range routes {
		nr := nlRoute(r)
		nr.Type = unix.RTN_UNICAST
		if got, ok := ourRoute(*nr, r.V6); !ok || got != r {
			t.Errorf("route %v read back as %v, %v", r, got, ok)
		}
		nr.Dst = nil
		if got, ok := ourRoute(*nr, r.V6); !ok || got != r {
			t.Errorf("route %v without Dst read back as %v, %v", r, got, ok)
		}
	}
}

func TestPolicyNetlinkForeign(t *testing.T) {
	ours := nlRoute(policyRoute{Table: 52002, Index: 2, Gateway: ip("192.168.1.1")})
	ours.Type = unix.RTN_UNICAST
	_, lan, _ := net.ParseCIDR("192.168.1.0/24")
	for name, change := range map[string]func(r *netlink.Route){
		// NetworkManager's WireGuard puts "default dev wg0" in table
		// 51820 + hash % 500, which overlaps our range.
		"NetworkManager WireGuard": func(r *netlink.Route) {
			r.LinkIndex, r.Table, r.Gw, r.Scope, r.Protocol = 7, 52100, nil, netlink.SCOPE_LINK, unix.RTPROT_STATIC
		},
		"another protocol":        func(r *netlink.Route) { r.Protocol = unix.RTPROT_BOOT },
		"another adapter's table": func(r *netlink.Route) { r.Table = 52003 },
		"not a default route":     func(r *netlink.Route) { r.Dst = lan },
		"not unicast":             func(r *netlink.Route) { r.Type = unix.RTN_UNREACHABLE },
		"multipath":               func(r *netlink.Route) { r.MultiPath = []*netlink.NexthopInfo{{LinkIndex: 2}, {LinkIndex: 3}} },
		"no device":               func(r *netlink.Route) { r.LinkIndex, r.Gw = 0, nil },
	} {
		r := *ours
		change(&r)
		if got, ok := ourRoute(r, false); ok {
			t.Errorf("%s: claimed as %v", name, got)
		}
	}

	main := nlRule(policyRule{Priority: policyPrioMain, Table: rtTableMain, Suppress: true})
	src := nlRule(policyRule{Priority: policyPrioSource, Src: pfx("192.168.1.10/32"), Table: 52002})
	for name, c := range map[string]struct {
		base   *netlink.Rule
		change func(r *netlink.Rule)
	}{
		"NetworkManager WireGuard": {src, func(r *netlink.Rule) {
			r.Src, r.Table, r.Mark, r.Invert, r.Protocol = nil, 52100, 52100, true, unix.RTPROT_STATIC
		}},
		"untagged on a tagging kernel": {src, func(r *netlink.Rule) { r.Protocol = 0 }},
		"another priority":             {src, func(r *netlink.Rule) { r.Priority = 32702 }},
		"table out of range":           {src, func(r *netlink.Rule) { r.Table = 100 }},
		"fwmark":                       {src, func(r *netlink.Rule) { r.Mark = 1 }},
		"realm":                        {src, func(r *netlink.Rule) { r.Flow = 5 }},
		"interface":                    {src, func(r *netlink.Rule) { r.IifName = "eth0" }},
		"main without suppress":        {main, func(r *netlink.Rule) { r.SuppressPrefixlen = -1 }},
		"main with suppress 0":         {main, func(r *netlink.Rule) { r.SuppressPrefixlen = 0 }},
		"main from an address":         {main, func(r *netlink.Rule) { r.Src = src.Src }},
	} {
		r := *c.base
		c.change(&r)
		if got, ok := ourRule(r, false, true); ok {
			t.Errorf("%s: claimed as %v", name, got)
		}
	}
}
