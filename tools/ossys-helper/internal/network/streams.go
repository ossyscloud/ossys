package network

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

// stream is one connection of OSSys's: TCP, a program's WebSocket, or a UDP socket.
type stream struct {
	s        *session
	id       uint32
	kind     string // "tcp", "ws" or "udp"
	since    time.Time
	down, up atomic.Uint64
	ctx      context.Context
	end      context.CancelFunc

	look sync.Mutex // to and at
	to   string     // where it goes, as asked
	name string     // the name in that, if it was asked for by one
	at   netip.AddrPort

	out  sync.Mutex // what is sent to OSSys about it, in order; nothing after `over`
	over bool

	mu     sync.Mutex // the rest
	change *sync.Cond
	conn   net.Conn
	udp    *net.UDPConn
	ended  bool
	opened bool
	shut   bool
	may    int64 // bytes that may still be sent to OSSys
	takes  int64 // and that it may still send
	queue  []piece
	held   int // UDP: bytes waiting for OSSys
	ws     *client
}

// piece is something waiting its turn: bytes for the network, the half close (nil), a WebSocket's close, or (UDP) a
// datagram for OSSys with its sender in front.
type piece struct {
	data  []byte
	flags byte
	size  int // what it took of the credit
	code  int // a WebSocket's close, if not 0
}

func (s *session) stream(id uint32, kind, to string) *stream {
	t := &stream{s: s, id: id, kind: kind, to: to, since: time.Now(), may: window, takes: window}
	t.change = sync.NewCond(&t.mu)
	t.ctx, t.end = context.WithCancel(s.ctx)
	return t
}

func (t *stream) moved(down, up int) {
	t.down.Add(uint64(down))
	t.up.Add(uint64(up))
	t.s.job.down.Add(uint64(down))
	t.s.job.up.Add(uint64(up))
}

// tell sends something about the stream, unless its end has been told.
func (t *stream) tell(op byte, payload ...[]byte) bool {
	t.out.Lock()
	defer t.out.Unlock()
	return !t.over && t.s.send(op, t.id, payload...) == nil
}

// stop lets go of what it holds. Safe to call twice.
func (t *stream) stop() {
	t.end()
	t.mu.Lock()
	defer t.mu.Unlock()
	t.ended = true
	if t.conn != nil {
		t.conn.Close()
	}
	if t.udp != nil {
		t.udp.Close()
	}
	t.change.Broadcast()
}

// have gives the stream its connection; false (and the connection closed) if it was ended meanwhile.
func (t *stream) have(c net.Conn) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.ended {
		c.Close()
		return false
	}
	t.conn = c
	t.look.Lock()
	t.at = c.RemoteAddr().(*net.TCPAddr).AddrPort()
	t.at = netip.AddrPortFrom(t.at.Addr().Unmap(), t.at.Port())
	t.look.Unlock()
	return true
}

func (t *stream) open() {
	t.mu.Lock()
	t.opened = true
	t.mu.Unlock()
}

func (t *stream) credit(n int64) {
	t.mu.Lock()
	t.may = min(t.may+n, 1<<32)
	t.change.Broadcast()
	t.mu.Unlock()
}

// take is DATA from OSSys: false if it breaks the rules.
func (t *stream) take(p []byte) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.opened || t.shut || int64(len(p)) > t.takes || (t.kind == "ws" && len(p) == 0) {
		return false
	}
	t.takes -= int64(len(p))
	if t.kind == "ws" {
		t.queue = append(t.queue, piece{data: p[1:], flags: p[0], size: len(p)})
	} else if len(p) > 0 {
		t.queue = append(t.queue, piece{data: p, size: len(p)})
	}
	t.change.Broadcast()
	return true
}

func (t *stream) shutdown() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.opened || t.shut {
		return false
	}
	t.shut = true
	t.queue = append(t.queue, piece{})
	t.change.Broadcast()
	return true
}

// next waits for something in the queue; false once the stream has ended.
func (t *stream) next() (piece, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for len(t.queue) == 0 && !t.ended {
		t.change.Wait()
	}
	if t.ended {
		return piece{}, false
	}
	p := t.queue[0]
	t.queue = t.queue[1:]
	t.held -= p.size
	return p, true
}

// room waits until at least `least` bytes may be sent to OSSys, and gives how many may; 0 once the stream has ended.
func (t *stream) room(least int64) int {
	t.mu.Lock()
	defer t.mu.Unlock()
	for t.may < least && !t.ended {
		t.change.Wait()
	}
	if t.ended {
		return 0
	}
	return int(min(t.may, maxPayload))
}

func (t *stream) spent(n int) {
	t.mu.Lock()
	t.may -= int64(n)
	t.mu.Unlock()
}

// repay gives credit back for what has reached the network.
func (t *stream) repay(owed *int, n int) {
	*owed += n
	t.mu.Lock()
	give := 0
	if *owed >= creditStep || (t.kind == "ws" && t.takes < creditStep) {
		give, *owed = *owed, 0
		t.takes += int64(give)
	}
	t.mu.Unlock()
	if give > 0 {
		t.tell(opRCredit, u32(give))
	}
}

// lost ends the stream for an error of the network's.
func (t *stream) lost(err error) {
	code, _ := told(err)
	t.s.finish(t, code)
}

// ---- TCP

func (s *session) openTCP(id uint32, p []byte) error {
	if len(p) < 3 {
		return failure{invalid, "bad OPEN_TCP"}
	}
	port := int(binary.LittleEndian.Uint16(p))
	a, rest, err := readAddress(p[2:])
	if err != nil || len(rest) > 0 {
		return failure{invalid, "bad OPEN_TCP"}
	}
	t := s.stream(id, "tcp", shown(a.String(), port))
	t.name = a.name
	if err := s.add(id, t); err != nil {
		return err
	}
	go func() {
		c, err := s.dial(t.ctx, a, port)
		if err != nil {
			s.failOpen(t, err)
			return
		}
		if !t.have(c) {
			return
		}
		if err := s.check(t.at.Addr(), port, t.name); err != nil { // (the list changed as it was being made)
			s.failOpen(t, err)
			return
		}
		here := c.LocalAddr().(*net.TCPAddr).AddrPort()
		t.open()
		if !t.tell(opOpened, u16(int(here.Port())), wire(here.Addr())) {
			return
		}
		go t.writeTCP()
		t.readTCP()
	}()
	return nil
}

func (t *stream) readTCP() {
	buf := make([]byte, maxPayload)
	for {
		most := t.room(1)
		if most == 0 {
			return
		}
		n, err := t.conn.Read(buf[:most])
		if n > 0 {
			t.spent(n)
			t.moved(n, 0)
			if !t.tell(opRData, buf[:n]) {
				return
			}
		}
		if errors.Is(err, io.EOF) {
			t.tell(opEOF)
			return
		}
		if err != nil {
			t.lost(err)
			return
		}
	}
}

func (t *stream) writeTCP() {
	owed := 0
	for {
		p, ok := t.next()
		if !ok {
			return
		}
		if p.data == nil {
			t.conn.(*net.TCPConn).CloseWrite()
			return
		}
		if _, err := t.conn.Write(p.data); err != nil {
			t.lost(err)
			return
		}
		t.moved(0, len(p.data))
		t.repay(&owed, p.size)
	}
}

// ---- UDP

func (s *session) openUDP(id uint32, p []byte) error {
	if len(p) != 3 || (p[2] != 4 && p[2] != 6) {
		return failure{invalid, "bad OPEN_UDP"}
	}
	network, any := "udp4", netip.IPv4Unspecified()
	if p[2] == 6 {
		network, any = "udp6", netip.IPv6Unspecified()
	}
	t := s.stream(id, "udp", "")
	if err := s.add(id, t); err != nil {
		return err
	}
	c, err := net.ListenUDP(network, net.UDPAddrFromAddrPort(netip.AddrPortFrom(any, binary.LittleEndian.Uint16(p))))
	if err != nil {
		s.drop(t)
		t.stop()
		return err
	}
	c.SetReadBuffer(udpHeld)
	port := int(c.LocalAddr().(*net.UDPAddr).Port)
	t.mu.Lock()
	t.udp = c
	t.mu.Unlock()
	t.look.Lock()
	t.to = "datagrams, from port " + itoa(port)
	t.look.Unlock()
	t.tell(opOpened, u16(port), wire(any))
	go t.readUDP()
	go func() {
		for {
			p, ok := t.next()
			if !ok || !t.tell(opRData, p.data) {
				return
			}
			t.moved(p.size-udpEach, 0)
		}
	}()
	return nil
}

func (t *stream) readUDP() {
	buf := make([]byte, 65536)
	for {
		n, from, err := t.udp.ReadFromUDPAddrPort(buf)
		if err != nil {
			t.mu.Lock()
			over := t.ended
			t.mu.Unlock()
			if over || errors.Is(err, net.ErrClosed) {
				return
			}
			if n == 0 {
				time.Sleep(time.Millisecond) // (one datagram's trouble is not the socket's)
			}
			continue
		}
		who := from.Addr().Unmap()
		// (What a device or program that is not ticked sends unasked does not come in either.)
		if t.s.check(who, 0, "") != nil {
			continue
		}
		data := append(append(u16(int(from.Port())), wire(who)...), buf[:n]...)
		if len(data) > maxPayload {
			continue
		}
		t.mu.Lock()
		if size := n + udpEach; t.held+size <= udpHeld {
			t.held += size
			t.queue = append(t.queue, piece{data: data, size: size})
			t.change.Broadcast()
		}
		t.mu.Unlock()
	}
}

// datagram sends one. To an address it goes at once, so that they stay in order; to a name once it is looked up.
func (s *session) datagram(t *stream, p []byte) error {
	if len(p) < 3 {
		return failure{invalid, "bad datagram header"}
	}
	port := int(binary.LittleEndian.Uint16(p))
	a, data, err := readAddress(p[2:])
	if err != nil {
		return err
	}
	send := func() error {
		err := s.policy.checkPort(port)
		var all []netip.Addr
		if err == nil {
			all, err = s.targets(t.ctx, a, "ip", port)
		}
		six := t.udp.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap().Is6()
		for _, ip := range all {
			if ip.Is6() != six {
				err = failure{invalid, "the address's family is not the socket's"}
				continue
			}
			to := netip.AddrPortFrom(ip, uint16(port))
			if _, err = t.udp.WriteToUDPAddrPort(data, to); err == nil {
				t.look.Lock()
				t.at = to
				t.to = to.String() + " and others from the same port"
				if t.up.Load() == 0 {
					t.to = to.String()
				}
				t.look.Unlock()
				t.moved(0, len(data))
				return nil
			}
			break
		}
		s.noted(shown(a.String(), port), err)
		return err
	}
	if a.name == "" {
		return send()
	}
	select {
	case s.lookups <- struct{}{}:
	default:
		return failure{tooMany, "too many names being looked up"}
	}
	go func() {
		defer func() { <-s.lookups }()
		if err := send(); err != nil && t.ctx.Err() == nil {
			s.fail(t.id, err)
		}
	}()
	return nil
}
