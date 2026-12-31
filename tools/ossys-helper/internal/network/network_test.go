package network

import (
	"bytes"
	"encoding/binary"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"ossys-helper/internal/ws"
)

func testPolicy(home, computer bool) *policy {
	p := newPolicy(func() bool { return home }, func() bool { return computer }, func(port int) bool { return port == 7678 })
	p.own.list = func() ([]net.Addr, error) {
		var out []net.Addr
		for _, c := range []string{"192.168.1.20/24", "2a01:4f8:1:2:3:4:5:6/128", "127.0.0.1/8"} {
			ip, n, _ := net.ParseCIDR(c)
			out = append(out, &net.IPNet{IP: ip, Mask: n.Mask})
		}
		return out, nil
	}
	return p
}

func TestPrivateAddresses(t *testing.T) {
	off, on, home, computer := testPolicy(false, false), testPolicy(true, true), testPolicy(true, false), testPolicy(false, true)
	for _, a := range []string{"10.1.2.3", "192.168.0.1", "172.16.5.5", "169.254.1.1", "127.0.0.1", "::1", "fe80::1", "fe80::1%eth0", "::ffff:10.0.0.1",
		"::10.0.0.1", "100.64.0.1", "0.0.0.0", "::", "224.0.0.1", "255.255.255.255", "64:ff9b::a00:1", "64:ff9b:1::a00:1", "2002:a00:1::1", "2001:0:a00:1::1",
		"fd00::1", "fec0::1", "ff02::1", "2001:db8::1", "2a01:4f8:1:2::99"} { // (the last: another device of the home's, by its public address)
		if off.check(netip.MustParseAddr(a), 80) == nil {
			t.Errorf("%s is reached with the home network not ticked", a)
		}
	}
	for _, a := range []string{"93.184.216.34", "2606:2800:220:1::1", "2a01:4f8:1:3::1"} {
		if err := off.check(netip.MustParseAddr(a), 80); err != nil {
			t.Errorf("%s: %v", a, err)
		}
	}
	for _, a := range []string{"192.168.1.1", "10.1.2.3", "fd00::1", "2a01:4f8:1:2::99", "::ffff:10.0.0.1", "224.0.0.1"} {
		if home.check(netip.MustParseAddr(a), 80) != nil || computer.check(netip.MustParseAddr(a), 80) == nil {
			t.Errorf("%s does not go by the home network's tick alone", a)
		}
	}
	for _, a := range []string{"127.0.0.1", "127.9.9.9", "::1", "0.0.0.0", "::", "::ffff:127.0.0.1", "192.168.1.20", "2a01:4f8:1:2:3:4:5:6"} {
		if home.check(netip.MustParseAddr(a), 80) == nil || computer.check(netip.MustParseAddr(a), 80) != nil {
			t.Errorf("%s does not go by this computer's tick alone", a)
		}
	}
	for _, a := range []string{"64:ff9b::7f00:1", "2002:7f00:1::1", "2001:0:a00:1::80ff:fffe"} { // (this computer, carried by something that is not)
		if home.check(netip.MustParseAddr(a), 80) == nil || computer.check(netip.MustParseAddr(a), 80) == nil || on.check(netip.MustParseAddr(a), 80) != nil {
			t.Errorf("%s does not need both ticks", a)
		}
	}
	for _, a := range []string{"127.0.0.1", "127.9.9.9", "::1", "0.0.0.0", "::", "::ffff:127.0.0.1", "192.168.1.20", "::ffff:192.168.1.20", "64:ff9b::7f00:1"} {
		if on.check(netip.MustParseAddr(a), 7678) == nil {
			t.Errorf("the app's own port is reached by %s", a)
		}
	}
	if on.checkPort(25) == nil {
		t.Error("port 25")
	}
}

// page is OSSys's end of a session, on a real socket.
type page struct {
	t *testing.T
	c net.Conn
}

func open(t *testing.T) *page {
	p, _ := openJob(t)
	return p
}

func openJob(t *testing.T) (*page, *Job) {
	j := New("test", func(port int) bool { return port == 1 })
	j.SetTick(computerTick, true)
	j.Start()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, _ := ws.Upgrade(w, r, 5+maxPayload); c != nil {
			j.Serve(c)
			c.Close(1000, "")
		}
	}))
	t.Cleanup(s.Close)
	c, err := net.Dial("tcp", s.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n"))
	for head := []byte{}; !bytes.HasSuffix(head, []byte("\r\n\r\n")); {
		b := make([]byte, 1)
		if _, err := c.Read(b); err != nil {
			t.Fatal(err)
		}
		head = append(head, b...)
	}
	p := &page{t, c}
	if op, _, _ := p.recv(); op != opWelcome {
		t.Fatal("no WELCOME")
	}
	return p, j
}

func (p *page) send(op byte, id uint32, payload []byte) {
	p.c.Write(ws.AppendFrame(nil, ws.Binary, true, true, binary.LittleEndian.AppendUint32([]byte{op}, id), payload))
}

func (p *page) recv() (byte, uint32, []byte) {
	p.t.Helper()
	p.c.SetReadDeadline(time.Now().Add(3 * time.Second))
	full := func(n int) []byte {
		b := make([]byte, n)
		for at := 0; at < n; {
			k, err := p.c.Read(b[at:])
			if err != nil {
				p.t.Fatal(err)
			}
			at += k
		}
		return b
	}
	n := int(full(2)[1])
	if n == 126 {
		n = int(binary.BigEndian.Uint16(full(2)))
	} else if n == 127 {
		n = int(binary.BigEndian.Uint64(full(8)))
	}
	m := full(n)
	return m[0], binary.LittleEndian.Uint32(m[1:]), m[5:]
}

// A page that sends more than it was given leave to: the far end reads nothing, so nothing is given back.
func TestBeyondCredit(t *testing.T) {
	l, _ := net.Listen("tcp4", "127.0.0.1:0")
	defer l.Close()
	j := New("test", func(port int) bool { return port == 1 })
	j.Start()
	s := newSession(j, nil, j.policy)
	x := s.stream(1, "tcp", "")
	x.open()
	for range 4 {
		if !x.take(make([]byte, 65536)) {
			t.Fatal("within its credit, and refused")
		}
	}
	if x.take([]byte{1}) {
		t.Fatal("beyond its credit, and taken")
	}
	// And the end as the page is told it.
	p := open(t)
	p.send(opOpenTCP, 1, append(u16(l.Addr().(*net.TCPAddr).Port), 4, 127, 0, 0, 1))
	if op, _, _ := p.recv(); op != opOpened {
		t.Fatal("not opened")
	}
	p.send(opShutdown, 1, nil)
	p.send(opData, 1, []byte("after the half close"))
	if op, id, why := p.recv(); op != opClosed || id != 1 || binary.LittleEndian.Uint16(why) != invalid {
		t.Fatalf("%x %d %v", op, id, why)
	}
}

// A burst of datagrams waits for a page that is not reading, none dropped.
func TestBurstHeld(t *testing.T) {
	p := open(t)
	p.send(opOpenUDP, 1, []byte{0, 0, 4})
	_, _, at := p.recv()
	c, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(binary.LittleEndian.Uint16(at))})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	const many = 500
	for i := range many {
		c.Write(append(u16(i), make([]byte, 1200)...))
		if i%50 == 0 {
			time.Sleep(2 * time.Millisecond)
		}
	}
	time.Sleep(200 * time.Millisecond)
	for i := range many {
		if op, _, d := p.recv(); op != opRData || int(binary.LittleEndian.Uint16(d[7:])) != i {
			t.Fatalf("datagram %d: %x", i, op)
		}
	}
}

// What is on the user's list, and what is not: names, numbers and ports.
func TestList(t *testing.T) {
	for _, x := range []struct{ entry, kept, yes, no string }{
		{"www.example.com", "www.example.com", "www.example.com WWW.Example.COM. www.example.com:22", "example.com a.www.example.com www.example.com.evil.test 192.0.2.1"},
		{"*.example.com", "*.example.com", "a.example.com a.b.example.com", "example.com aexample.com"},
		{"www.example*", "www.example*", "www.example.com www.example.co.uk www.example.evil.test", "example.com"},
		{"https://user@www.example.com/*", "www.example.com", "www.example.com", "other.example.com"},
		{" Www.Example.com.:443 ", "www.example.com:443", "www.example.com:443 www.example.com", "www.example.com:80"},
		{"b\u00fccher.example", "b\u00fccher.example", "xn--bcher-kva.example B\u00dcCHER.example", "bucher.example"},
		{"*.xn--bcher-kva.example", "*.b\u00fccher.example", "a.b\u00fccher.example a.xn--bcher-kva.example", "a.example"},
		{"192.0.2.0/24", "192.0.2.0/24", "192.0.2.7 192.0.2.7:22 ::ffff:192.0.2.7", "192.0.3.7 a.example"},
		{"192.0.2.9:443", "192.0.2.9:443", "192.0.2.9:443", "192.0.2.9:80 192.0.2.8:443"},
		{"192.0.2.*", "192.0.2.*", "192.0.2.7", "192.0.20.7"},
		{"[2001:db9::1]:443", "[2001:db9::1]:443", "[2001:db9::1]:443", "[2001:db9::2]:443"},
		{"2001:db9::/32", "2001:db9::/32", "2001:db9:1::1", "2001:dba::1"},
		{"*", "*", "a.example 192.0.2.7 2001:db9::1", ""},
	} {
		e, err := readEntry(x.entry)
		if err != nil || e.text != x.kept {
			t.Errorf("%s is read as %q, %v", x.entry, e.text, err)
			continue
		}
		var l list
		l.set(true, []string{e.text})
		ask := func(s string) error {
			host, port := s, 0
			if h, p, err := net.SplitHostPort(s); err == nil {
				host = h
				port, _ = net.LookupPort("tcp", p)
			}
			if ip, err := netip.ParseAddr(host); err == nil {
				if (l.name(host, port) == nil) != (l.number(ip, port, "") == nil) {
					t.Errorf("%s: as a name and as a number differ", s)
				}
				return l.number(ip, port, "")
			}
			return l.name(host, port)
		}
		for _, s := range strings.Fields(x.yes) {
			if ask(s) != nil {
				t.Errorf("%s does not cover %s", x.entry, s)
			}
		}
		for _, s := range strings.Fields(x.no) {
			if ask(s) == nil {
				t.Errorf("%s covers %s", x.entry, s)
			}
		}
	}
	for _, s := range []string{"", "a b", "https://", "a:b:c", "a.example:0", "a.example:99999", "192.0.2.0/33", "a?b", "."} {
		if e, err := readEntry(s); err == nil {
			t.Errorf("%q was taken, as %q", s, e.text)
		}
	}
	for s, notes := range map[string]int{"www.google*": 1, "*google.com": 1, "*.google.com": 1, "www.google.com": 0, "www.google.com/*": 0, "*": 1, "10.0.0.1": 1} {
		if e, _ := readEntry(s); len(e.notes) != notes {
			t.Errorf("%s: %q", s, e.notes)
		}
	}
	// A number is allowed once an allowed name was found to be it, for that name's ports, until the name is off the list. None is with the
	// list empty, and all are with the choice off.
	var l list
	ip := netip.MustParseAddr("192.0.2.7")
	l.set(true, []string{"a.example:443"})
	l.found("A.example", []netip.Addr{ip})
	if l.number(ip, 443, "") != nil || l.number(ip, 80, "") == nil || l.number(ip.Next(), 443, "") == nil {
		t.Error("the number of an allowed name")
	}
	l.set(true, nil)
	if l.number(ip, 443, "") == nil || l.name("a.example", 0) == nil {
		t.Error("an empty list allows something")
	}
	l.set(false, nil)
	if l.number(ip, 80, "") != nil || l.name("b.example", 0) != nil {
		t.Error("the choice is off")
	}
}

// The list changed while a connection is open: OSSys is told, and the connection ends.
func TestListChanged(t *testing.T) {
	l, _ := net.Listen("tcp4", "127.0.0.1:0")
	defer l.Close()
	p, j := openJob(t)
	at := l.Addr().(*net.TCPAddr)
	p.send(opOpenTCP, 1, append(u16(at.Port), 4, 127, 0, 0, 1))
	if op, _, _ := p.recv(); op != opOpened {
		t.Fatal("not opened")
	}
	j.SetList(true, []string{"127.0.0.1:" + itoa(at.Port)})
	if op, _, on := p.recv(); op != opList || on[0] != 1 {
		t.Fatal("OSSys was not told")
	}
	j.SetList(true, []string{"a.example"})
	if op, id, why := p.recv(); op != opClosed || id != 1 || binary.LittleEndian.Uint16(why) != denied {
		t.Fatalf("%x %d %v", op, id, why)
	}
	p.send(opOpenTCP, 2, append(u16(at.Port), 4, 127, 0, 0, 1))
	if op, _, why := p.recv(); op != 0x8f || binary.LittleEndian.Uint16(why) != denied {
		t.Fatal("opened to what is not on the list")
	}
	// (An entry does not open what the policy refuses.)
	j.SetTick(computerTick, false)
	j.SetList(true, []string{"127.0.0.1"})
	p.send(opOpenTCP, 3, append(u16(at.Port), 4, 127, 0, 0, 1))
	if op, _, _ := p.recv(); op != 0x8f {
		t.Fatal("an entry opened this computer")
	}
	if s := j.State().(map[string]any); len(s["refused"].([]refusal)) != 2 || s["refused"].([]refusal)[1].Host != "127.0.0.1" {
		t.Error("what was refused is not shown")
	}
}
