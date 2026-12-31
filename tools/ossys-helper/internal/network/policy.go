package network

import (
	"encoding/binary"
	"net"
	"net/netip"
	"sync"
	"time"
)

// What is not the public internet, refused unless the user ticks the home network (or, for what of it is this computer's own, this computer): tools/ossys-netd's list, and of IPv6
// everything outside 2000::/3 (so mapped, NAT64, unique-local, link-local, multicast and the reserved ranges whole),
// Teredo and the protocols' own block, 6to4 and the documentation ranges.
var refused4 = prefixes("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
	"192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4")
var public6 = netip.MustParsePrefix("2000::/3")
var refused6 = prefixes("2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20")

func prefixes(list ...string) (out []netip.Prefix) {
	for _, p := range list {
		out = append(out, netip.MustParsePrefix(p))
	}
	return
}

func in(list []netip.Prefix, a netip.Addr) bool {
	for _, p := range list {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// carried gives the IPv4 addresses an IPv6 one stands for: mapped, compatible, NAT64, 6to4 and Teredo.
func carried(a netip.Addr) (out []netip.Addr) {
	if !a.Is6() {
		return nil
	}
	b := a.As16()
	four := func(at int) netip.Addr { return netip.AddrFrom4([4]byte(b[at : at+4])) }
	head := binary.BigEndian.Uint32(b[:4])
	switch {
	case a.Is4In6(), head == 0 && binary.BigEndian.Uint64(b[4:12]) == 0, head == 0x0064ff9b:
		out = append(out, four(12))
	case head>>16 == 0x2002:
		out = append(out, four(2))
	case head == 0x20010000:
		c := four(12).As4()
		out = append(out, four(4), netip.AddrFrom4([4]byte{^c[0], ^c[1], ^c[2], ^c[3]}))
	}
	return
}

func forms(a netip.Addr) []netip.Addr {
	a = a.WithZone("")
	return append([]netip.Addr{a.Unmap()}, carried(a)...)
}

// own are this computer's networks, as its interfaces have them: looked at again after a few seconds, as they change.
type own struct {
	mu   sync.Mutex
	at   time.Time
	nets []netip.Prefix
	list func() ([]net.Addr, error)
}

func (o *own) now() []netip.Prefix {
	o.mu.Lock()
	defer o.mu.Unlock()
	if time.Since(o.at) < 5*time.Second && o.nets != nil {
		return o.nets
	}
	all, _ := o.list()
	nets := []netip.Prefix{}
	for _, a := range all {
		if n, ok := a.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(n.IP); ok {
				bits, _ := n.Mask.Size()
				nets = append(nets, netip.PrefixFrom(ip.Unmap(), bits))
			}
		}
	}
	o.nets, o.at = nets, time.Now()
	return nets
}

// is: one of this computer's own addresses.
func (o *own) is(a netip.Addr) bool {
	for _, p := range o.now() {
		if p.Addr() == a {
			return true
		}
	}
	return false
}

// near: in one of the networks this computer is on. A home's devices have public IPv6 addresses too, beside this
// computer's own: an address in the same /64 is one of them, whatever length the interface says.
func (o *own) near(a netip.Addr) bool {
	for _, p := range o.now() {
		if p.Addr().Is6() && !p.Addr().Is4In6() && p.Bits() > 64 {
			p = netip.PrefixFrom(p.Addr(), 64)
		}
		if p.Bits() > 0 && p.Contains(a) {
			return true
		}
	}
	return false
}

// policy says where no connection goes.
type policy struct {
	home, computer func() bool    // the two ticks
	never          func(int) bool // the ports of this computer that are the app's own business, whatever is ticked
	own            *own
}

func newPolicy(home, computer func() bool, never func(int) bool) *policy {
	return &policy{home: home, computer: computer, never: never, own: &own{list: net.InterfaceAddrs}}
}

func (p *policy) checkPort(port int) error {
	if port == 25 {
		return failure{denied, "port 25 (sending mail) is always refused"}
	}
	return nil
}

var zero4 = netip.MustParsePrefix("0.0.0.0/8")

// mine: this computer, by one form of an address.
func (p *policy) mine(one netip.Addr) bool {
	return one.IsLoopback() || one.IsUnspecified() || zero4.Contains(one) || p.own.is(one)
}

// near says what an address is besides the public internet, in all the forms it may be written in: this computer
// itself, something else that is private, or (of one that carries others) both.
func (p *policy) near(a netip.Addr) (computer, home bool) {
	a = a.WithZone("")
	for _, one := range forms(a) {
		if p.mine(one) {
			computer = true
		} else if (one.Is4() && in(refused4, one)) || (one.Is6() && (!public6.Contains(one) || in(refused6, one))) || p.own.near(one) {
			home = true
		}
	}
	return
}

func (p *policy) check(a netip.Addr, port int) error {
	computer, home := p.near(a)
	switch {
	case computer && port != 0 && p.never(port):
		return failure{denied, "OSSys Helper itself is never reached through it"}
	case computer && !p.computer():
		return failure{denied, "this computer itself is not reached unless you tick it in OSSys Helper"}
	case home && !p.home():
		return failure{denied, "devices on your home network are not reached unless you tick it in OSSys Helper"}
	}
	return nil
}
