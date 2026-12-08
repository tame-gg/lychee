package tun

import (
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"
)

var (
	ip  = netip.MustParseAddr
	pfx = netip.MustParsePrefix
)

func addrs(s ...string) []netip.Addr {
	var out []netip.Addr
	for _, a := range s {
		out = append(out, ip(a))
	}
	return out
}

func mainRule(v6 bool) policyRule {
	return policyRule{Priority: policyPrioMain, V6: v6, Table: rtTableMain, Suppress: true}
}

func srcRule(src string, table int) policyRule {
	p := pfx(src)
	return policyRule{Priority: policyPrioSource, V6: p.Addr().Is6(), Src: p, Table: table}
}

func twoAdapters() []policyAdapter {
	return []policyAdapter{
		{
			Index: 3, Name: "wlan0",
			Gateway4: ip("10.0.0.1"), Gateway6: ip("fe80::2"),
			Addrs: addrs("10.0.0.20", "fe80::20", "2001:db8:2::20"),
		},
		{
			Index: 2, Name: "eth0",
			Gateway4: ip("192.168.1.1"), Gateway6: ip("fe80::1"),
			Addrs: addrs("192.168.1.10", "2001:db8:1::10", "fe80::10", "2001:db8:1::abcd"),
		},
	}
}

func checkPlan(t *testing.T, gotRules []policyRule, gotRoutes []policyRoute, wantRules []policyRule, wantRoutes []policyRoute) {
	t.Helper()
	if !slices.Equal(gotRules, wantRules) {
		t.Errorf("rules:\n got %v\nwant %v", gotRules, wantRules)
	}
	if !slices.Equal(gotRoutes, wantRoutes) {
		t.Errorf("routes:\n got %v\nwant %v", gotRoutes, wantRoutes)
	}
}

func TestPlanPolicyTwoAdapters(t *testing.T) {
	rules, routes, _ := planPolicy(twoAdapters(), nil)
	checkPlan(t, rules, routes,
		[]policyRule{
			mainRule(false),
			mainRule(true),
			srcRule("192.168.1.10/32", 52002),
			srcRule("10.0.0.20/32", 52003),
			srcRule("2001:db8:1::10/128", 52002),
			srcRule("2001:db8:1::abcd/128", 52002),
			srcRule("2001:db8:2::20/128", 52003),
		},
		[]policyRoute{
			{Table: 52002, Index: 2, Gateway: ip("192.168.1.1")},
			{Table: 52002, V6: true, Index: 2, Gateway: ip("fe80::1")},
			{Table: 52003, Index: 3, Gateway: ip("10.0.0.1")},
			{Table: 52003, V6: true, Index: 3, Gateway: ip("fe80::2")},
		})
	if got := rules[0].String(); got != "ip -4 rule pref 32700 from all lookup main suppress_prefixlength 1" {
		t.Errorf("main rule: %q", got)
	}
	if got := rules[2].String(); got != "ip -4 rule pref 32701 from 192.168.1.10 lookup 52002" {
		t.Errorf("source rule: %q", got)
	}
	if got := routes[1].String(); got != "ip -6 route default via fe80::1 ifindex 2 table 52002" {
		t.Errorf("route: %q", got)
	}
}

func TestPlanPolicyNoGatewayNoTable(t *testing.T) {
	adapters := []policyAdapter{
		{Index: 2, Name: "eth0", Gateway4: ip("192.168.1.1"), Addrs: addrs("192.168.1.10", "2001:db8:1::10")},
		{Index: 5, Name: "docker0", Addrs: addrs("172.17.0.1", "fd00:dead::1")},
	}
	rules, routes, _ := planPolicy(adapters, nil)
	checkPlan(t, rules, routes,
		[]policyRule{mainRule(false), srcRule("192.168.1.10/32", 52002)},
		[]policyRoute{{Table: 52002, Index: 2, Gateway: ip("192.168.1.1")}})

	rules, routes, _ = planPolicy(adapters[1:], nil)
	if rules != nil || routes != nil {
		t.Errorf("adapter without a gateway: got %v %v", rules, routes)
	}
	rules, routes, _ = planPolicy(nil, nil)
	if rules != nil || routes != nil {
		t.Errorf("no adapters: got %v %v", rules, routes)
	}
}

func TestPlanPolicyGatewayWithoutAddress(t *testing.T) {
	rules, routes, _ := planPolicy([]policyAdapter{
		{Index: 4, Name: "wwan0", Gateway4: ip("10.64.0.1"), Gateway6: ip("fe80::1"), Addrs: addrs("fe80::4")},
	}, nil)
	if rules != nil || routes != nil {
		t.Errorf("no routable address: got %v %v", rules, routes)
	}
}

func TestPlanPolicyOnLinkDefault(t *testing.T) {
	rules, routes, _ := planPolicy([]policyAdapter{
		{Index: 7, Name: "ppp0", Gateway4: netip.IPv4Unspecified(), Addrs: addrs("100.64.3.9")},
		{Index: 8, Name: "eth1", Gateway4: ip("203.0.113.1"), OnLink4: true, Addrs: addrs("203.0.113.77")},
	}, nil)
	checkPlan(t, rules, routes,
		[]policyRule{mainRule(false), srcRule("100.64.3.9/32", 52007), srcRule("203.0.113.77/32", 52008)},
		[]policyRoute{
			{Table: 52007, Index: 7, Gateway: netip.IPv4Unspecified()},
			{Table: 52008, Index: 8, Gateway: ip("203.0.113.1"), OnLink: true},
		})
	if got := routes[0].String(); got != "ip -4 route default ifindex 7 table 52007" {
		t.Errorf("on-link route: %q", got)
	}
	if got := routes[1].String(); got != "ip -4 route default via 203.0.113.1 ifindex 8 table 52008 onlink" {
		t.Errorf("onlink route: %q", got)
	}
}

func TestPlanPolicySkipsUnusableInput(t *testing.T) {
	rules, routes, _ := planPolicy([]policyAdapter{
		{Index: 3, Name: "eth1", Gateway4: ip("192.168.1.1"), Addrs: addrs("192.168.1.10", "192.168.1.12")},
		{
			Index: 2, Name: "eth0",
			Gateway4: netip.AddrFrom16(ip("192.168.1.1").As16()),
			Gateway6: ip("fe80::1%eth0"),
			Addrs: addrs("::ffff:192.168.1.10", "127.0.0.2", "169.254.7.7", "224.0.0.251", "0.0.0.0",
				"::1", "ff02::fb", "2001:db8::5%eth0", "2001:db8::5", "192.168.1.11"),
		},
		{Index: 0, Name: "bad", Gateway4: ip("10.0.0.1"), Addrs: addrs("10.0.0.2")},
		{Index: policyTableCount, Name: "huge", Gateway4: ip("10.1.0.1"), Addrs: addrs("10.1.0.2")},
		{Index: 9, Name: "mismatch", Gateway4: ip("fe80::9"), Gateway6: ip("10.9.0.1"), Addrs: addrs("10.9.0.2", "2001:db8:9::2")},
	}, nil)
	checkPlan(t, rules, routes,
		[]policyRule{
			mainRule(false),
			mainRule(true),
			srcRule("192.168.1.10/32", 52002),
			srcRule("192.168.1.11/32", 52002),
			srcRule("192.168.1.12/32", 52003),
			srcRule("2001:db8::5/128", 52002),
		},
		[]policyRoute{
			{Table: 52002, Index: 2, Gateway: ip("192.168.1.1")},
			{Table: 52002, V6: true, Index: 2, Gateway: ip("fe80::1")},
			{Table: 52003, Index: 3, Gateway: ip("192.168.1.1")},
		})
}

func TestPlanPolicyBusyTable(t *testing.T) {
	rules, routes, skipped := planPolicy(twoAdapters(), map[policySlot]bool{{52002, false}: true, {52200, false}: true})
	checkPlan(t, rules, routes,
		[]policyRule{
			mainRule(false),
			mainRule(true),
			srcRule("10.0.0.20/32", 52003),
			srcRule("2001:db8:1::10/128", 52002),
			srcRule("2001:db8:1::abcd/128", 52002),
			srcRule("2001:db8:2::20/128", 52003),
		},
		[]policyRoute{
			{Table: 52002, V6: true, Index: 2, Gateway: ip("fe80::1")},
			{Table: 52003, Index: 3, Gateway: ip("10.0.0.1")},
			{Table: 52003, V6: true, Index: 3, Gateway: ip("fe80::2")},
		})
	if want := []policySlot{{52002, false}}; !slices.Equal(skipped, want) {
		t.Errorf("skipped: got %v, want %v", skipped, want)
	}

	rules, routes, skipped = planPolicy(twoAdapters(), map[policySlot]bool{{52002, false}: true, {52003, false}: true})
	checkPlan(t, rules, routes,
		[]policyRule{
			mainRule(true),
			srcRule("2001:db8:1::10/128", 52002),
			srcRule("2001:db8:1::abcd/128", 52002),
			srcRule("2001:db8:2::20/128", 52003),
		},
		[]policyRoute{
			{Table: 52002, V6: true, Index: 2, Gateway: ip("fe80::1")},
			{Table: 52003, V6: true, Index: 3, Gateway: ip("fe80::2")},
		})
	if want := []policySlot{{52002, false}, {52003, false}}; !slices.Equal(skipped, want) {
		t.Errorf("skipped: got %v, want %v", skipped, want)
	}

	shared := []policyAdapter{
		{Index: 2, Name: "eth0", Gateway4: ip("192.168.1.1"), Addrs: addrs("192.168.1.10")},
		{Index: 3, Name: "eth1", Gateway4: ip("192.168.1.254"), Addrs: addrs("192.168.1.10")},
	}
	rules, routes, _ = planPolicy(shared, map[policySlot]bool{{52002, false}: true})
	checkPlan(t, rules, routes,
		[]policyRule{mainRule(false), srcRule("192.168.1.10/32", 52003)},
		[]policyRoute{{Table: 52003, Index: 3, Gateway: ip("192.168.1.254")}})
}

func TestPolicyRouteOwned(t *testing.T) {
	const (
		rtprotBoot   = 3
		rtprotStatic = 4
	)
	for _, c := range []struct {
		name                  string
		table, ifindex, proto int
		unicastDefault, ours  bool
	}{
		{"ours", 52002, 2, policyProto, true, true},
		{"ours, high ifindex", 117535, 65535, policyProto, true, true},
		// NetworkManager's WireGuard puts its default route in table
		// 51820 + hash % 500, which overlaps our range.
		{"NetworkManager WireGuard", 52100, 7, rtprotStatic, true, false},
		{"our table, other protocol", 52007, 7, rtprotBoot, true, false},
		{"our protocol, another adapter's table", 52100, 7, policyProto, true, false},
		{"not a unicast default", 52002, 2, policyProto, false, false},
		{"no adapter", 52000, 0, policyProto, true, false},
		{"out of range", 117536, 65536, policyProto, true, false},
	} {
		if got := policyRouteOwned(c.table, c.ifindex, c.proto, c.unicastDefault); got != c.ours {
			t.Errorf("%s: owned = %v", c.name, got)
		}
	}
}

func TestPolicyRuleProtoOwned(t *testing.T) {
	const rtprotKernel = 2
	for _, c := range []struct {
		proto        int
		tagged, ours bool
	}{
		{policyProto, true, true},
		{policyProto, false, true},
		{0, false, true},
		{0, true, false},
		{rtprotKernel, true, false},
		{rtprotKernel, false, false},
	} {
		if got := policyRuleProtoOwned(c.proto, c.tagged); got != c.ours {
			t.Errorf("proto %d, tagged %v: owned = %v", c.proto, c.tagged, got)
		}
	}
}

func TestPolicyTableRange(t *testing.T) {
	for _, c := range []struct {
		index, table int
		ok           bool
	}{{0, 0, false}, {-1, 0, false}, {1, 52001, true}, {65535, 117535, true}, {65536, 0, false}} {
		table, ok := policyTable(c.index)
		if table != c.table || ok != c.ok {
			t.Errorf("policyTable(%d) = %d, %v", c.index, table, ok)
		}
		if ok && !policyTableOwned(table) {
			t.Errorf("table %d not owned", table)
		}
	}
	for _, table := range []int{rtTableMain, 51820, 51999, 117536, 1836018789} {
		if policyTableOwned(table) {
			t.Errorf("table %d owned", table)
		}
	}
}

func TestDiffPolicyChangedAddress(t *testing.T) {
	before, beforeRoutes, _ := planPolicy(twoAdapters(), nil)
	adapters := twoAdapters()
	adapters[1].Addrs = addrs("192.168.1.11", "2001:db8:1::10", "fe80::10", "2001:db8:1::beef")
	after, afterRoutes, _ := planPolicy(adapters, nil)

	add, del := diffPolicy(before, after)
	if want := []policyRule{srcRule("192.168.1.11/32", 52002), srcRule("2001:db8:1::beef/128", 52002)}; !slices.Equal(add, want) {
		t.Errorf("add:\n got %v\nwant %v", add, want)
	}
	if want := []policyRule{srcRule("192.168.1.10/32", 52002), srcRule("2001:db8:1::abcd/128", 52002)}; !slices.Equal(del, want) {
		t.Errorf("del:\n got %v\nwant %v", del, want)
	}
	if add, del := diffPolicy(beforeRoutes, afterRoutes); add != nil || del != nil {
		t.Errorf("routes changed with only the addresses: add %v, del %v", add, del)
	}
	if add, del := diffPolicy(after, after); add != nil || del != nil {
		t.Errorf("no change: add %v, del %v", add, del)
	}
}

func TestDiffPolicyChangedGateway(t *testing.T) {
	before, beforeRoutes, _ := planPolicy(twoAdapters(), nil)
	adapters := twoAdapters()
	adapters[0].Gateway4 = ip("10.0.0.254")
	after, afterRoutes, _ := planPolicy(adapters, nil)

	if add, del := diffPolicy(before, after); add != nil || del != nil {
		t.Errorf("rules changed with only the gateway: add %v, del %v", add, del)
	}
	add, del := diffPolicy(beforeRoutes, afterRoutes)
	if want := []policyRoute{{Table: 52003, Index: 3, Gateway: ip("10.0.0.254")}}; !slices.Equal(add, want) {
		t.Errorf("add:\n got %v\nwant %v", add, want)
	}
	if want := []policyRoute{{Table: 52003, Index: 3, Gateway: ip("10.0.0.1")}}; !slices.Equal(del, want) {
		t.Errorf("del:\n got %v\nwant %v", del, want)
	}
}

func TestDiffPolicyRemovedAdapter(t *testing.T) {
	before, beforeRoutes, _ := planPolicy(twoAdapters(), nil)
	after, afterRoutes, _ := planPolicy(twoAdapters()[1:], nil)

	add, del := diffPolicy(before, after)
	if add != nil {
		t.Errorf("add: %v", add)
	}
	if want := []policyRule{srcRule("10.0.0.20/32", 52003), srcRule("2001:db8:2::20/128", 52003)}; !slices.Equal(del, want) {
		t.Errorf("del:\n got %v\nwant %v", del, want)
	}
	_, delRoutes := diffPolicy(beforeRoutes, afterRoutes)
	if len(delRoutes) != 2 || delRoutes[0].Table != 52003 || delRoutes[1].Table != 52003 {
		t.Errorf("deleted routes: %v", delRoutes)
	}

	_, del = diffPolicy(before, nil)
	if !slices.Equal(del, before) {
		t.Errorf("clearing everything:\n got %v\nwant %v", del, before)
	}
}

func TestDiffPolicyDuplicates(t *testing.T) {
	a, b := srcRule("192.168.1.10/32", 52002), srcRule("192.168.1.11/32", 52002)
	add, del := diffPolicy([]policyRule{a, a, b, b}, []policyRule{b, a, a})
	if !slices.Equal(add, nil) || !slices.Equal(del, nil) {
		t.Errorf("wanted duplicates: add %v, del %v", add, del)
	}
	add, del = diffPolicy([]policyRule{a, a}, []policyRule{b, b})
	if !slices.Equal(add, []policyRule{b}) || !slices.Equal(del, []policyRule{a, a}) {
		t.Errorf("stale duplicates: add %v, del %v", add, del)
	}
}

func TestJoinPolicyErrors(t *testing.T) {
	if err := joinPolicyErrors(nil); err != nil {
		t.Errorf("no errors: %v", err)
	}
	exists := errors.New("file exists")
	err := joinPolicyErrors([]error{
		errors.New("IPv4 table 52002 is in use by another program"),
		fmt.Errorf("add %v: %w", srcRule("192.168.1.10/32", 52002), exists),
	})
	want := "IPv4 table 52002 is in use by another program; add ip -4 rule pref 32701 from 192.168.1.10 lookup 52002: file exists"
	if got := err.Error(); got != want || strings.Contains(got, "\n") {
		t.Errorf("message:\n got %q\nwant %q", got, want)
	}
	if !errors.Is(err, exists) {
		t.Errorf("errors.Is lost the cause")
	}
}
