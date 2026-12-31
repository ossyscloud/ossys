package network

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/ws"
)

// The protocol's operations: from OSSys, then to it. (HELLO and ERROR are every job's: internal/helper.)
const (
	opOpenTCP, opOpenUDP, opData, opClose, opShutdown, opCredit      = 0x02, 0x03, 0x04, 0x05, 0x06, 0x07
	opResolve, opEcho, opOpenWS, opWSClose                           = 0x08, 0x09, 0x0a, 0x0b
	opWelcome, opOpened, opRData, opClosed, opEOF, opRCredit         = 0x81, 0x82, 0x84, 0x85, 0x86, 0x87
	opResolved, opEchoed, opWSOpened, opWSClosed, opList             = 0x88, 0x89, 0x8a, 0x8b, 0x8d
	wsBinary, wsMore                                            byte = 0x01, 0x02
)

const (
	maxPayload     = 65536
	window         = 262144
	creditStep     = 32768
	maxStreams     = 256
	maxRequests    = 16
	connectTimeout = 15 * time.Second
	resolveTimeout = 10 * time.Second
	udpHeld        = 1 << 20 // bytes of datagrams held for OSSys on each UDP stream; more are dropped, as the protocol says
	udpEach        = 64      // what each held counts for beside its bytes
	namesKept      = 256
)

func itoa(n int) string { return strconv.Itoa(n) }

func u16(n int) []byte { return binary.LittleEndian.AppendUint16(nil, uint16(n)) }
func u32(n int) []byte { return binary.LittleEndian.AppendUint32(nil, uint32(n)) }

// address is one on the wire: an IP address, or a name.
type address struct {
	ip   netip.Addr
	name string
}

func (a address) String() string {
	if a.name != "" {
		return a.name
	}
	return a.ip.String()
}

var errAddress = failure{invalid, "a malformed address"}

func cleanName(b []byte) (string, error) {
	name := string(b)
	if len(name) == 0 || len(name) > 253 || !utf8.ValidString(name) || strings.ContainsFunc(name, func(r rune) bool { return !unicode.IsPrint(r) || unicode.IsSpace(r) }) {
		return "", failure{invalid, "bad host name"}
	}
	return name, nil
}

// readAddress reads an address at the start of b, and gives what follows it.
func readAddress(b []byte) (address, []byte, error) {
	if len(b) == 0 {
		return address{}, nil, errAddress
	}
	switch kind, rest := b[0], b[1:]; {
	case kind == 4 && len(rest) >= 4:
		return address{ip: netip.AddrFrom4([4]byte(rest[:4]))}, rest[4:], nil
	case kind == 6 && len(rest) >= 16:
		return address{ip: netip.AddrFrom16([16]byte(rest[:16]))}, rest[16:], nil
	case kind == 0 && len(rest) >= 1 && len(rest) > int(rest[0]):
		name, err := cleanName(rest[1 : 1+int(rest[0])])
		return address{name: name}, rest[1+int(rest[0]):], err
	}
	return address{}, nil, errAddress
}

func wire(a netip.Addr) []byte {
	a = a.WithZone("").Unmap()
	kind := byte(4)
	if a.Is6() {
		kind = 6
	}
	return append([]byte{kind}, a.AsSlice()...)
}

// session is one page's connection.
type session struct {
	job    *Job
	ws     *ws.Conn
	policy *policy
	ctx    context.Context
	end    context.CancelFunc

	mu       sync.Mutex
	streams  map[uint32]*stream
	requests map[uint32]bool
	lookups  chan struct{}         // datagrams to names being looked up
	names    map[netip.Addr]string // what the addresses looked up here were looked up by, for the tab
}

func newSession(j *Job, c *ws.Conn, p *policy) *session {
	ctx, end := context.WithCancel(context.Background())
	return &session{job: j, ws: c, policy: p, ctx: ctx, end: end, streams: map[uint32]*stream{}, requests: map[uint32]bool{},
		lookups: make(chan struct{}, maxRequests), names: map[netip.Addr]string{}}
}

func (s *session) send(op byte, id uint32, payload ...[]byte) error {
	head := [5]byte{op}
	binary.LittleEndian.PutUint32(head[1:], id)
	return s.ws.Send(ws.Binary, append([][]byte{head[:]}, payload...)...)
}

func (s *session) fail(id uint32, err error) {
	code, why := told(err)
	s.send(helper.OpError, id, helper.ErrorPayload(code, why))
}

func (s *session) run() {
	defer func() {
		s.end()
		s.mu.Lock()
		all := s.streams
		s.streams = map[uint32]*stream{}
		s.mu.Unlock()
		for _, t := range all {
			t.stop()
		}
	}()
	hello, _ := json.Marshal(map[string]any{"version": 1, "name": helper.Name + " " + s.job.version, "features": features(), "list": s.job.list.on()})
	if s.send(opWelcome, 0, hello) != nil {
		return
	}
	for {
		m, text, err := s.ws.Read(time.Time{})
		if err == nil && text {
			err = ws.ProtocolError{Code: 1003, Reason: "text messages are not accepted"}
		}
		if err == nil && len(m) < 5 {
			err = ws.ProtocolError{Code: 1002, Reason: "frame too short"}
		}
		if err == nil {
			err = s.handle(m[0], binary.LittleEndian.Uint32(m[1:]), m[5:])
		}
		if err != nil {
			var p ws.ProtocolError
			if errors.As(err, &p) {
				s.fail(0, failure{invalid, p.Reason})
				s.ws.Close(p.Code, p.Reason)
			}
			return
		}
	}
}

// handle does what one frame asks. An error ends the connection.
func (s *session) handle(op byte, id uint32, p []byte) error {
	if op == helper.OpHello {
		return ws.ProtocolError{Code: 1002, Reason: "HELLO sent twice"}
	}
	if op < opOpenTCP || op > opWSClose {
		s.fail(id, failure{invalid, "unknown operation"})
		return nil
	}
	if id == 0 {
		return ws.ProtocolError{Code: 1002, Reason: "stream number 0 is not a stream"}
	}
	s.mu.Lock()
	t := s.streams[id]
	s.mu.Unlock()
	var err error
	switch op {
	case opOpenTCP:
		err = s.openTCP(id, p)
	case opOpenUDP:
		err = s.openUDP(id, p)
	case opOpenWS:
		err = s.openWS(id, p)
	case opData:
		switch {
		case t == nil:
			err = failure{invalid, "no such stream"}
		case t.udp != nil:
			err = s.datagram(t, p)
		case !t.take(p):
			s.finish(t, invalid)
		}
	case opClose:
		if t != nil { // (one already gone: its CLOSED is on the way)
			s.finish(t, 0)
		}
	case opShutdown:
		if t == nil || t.kind != "tcp" || !t.shutdown() {
			err = failure{invalid, "SHUTDOWN needs an open TCP stream, once"}
		}
	case opCredit:
		if t == nil || t.udp != nil || len(p) != 4 {
			err = failure{invalid, "CREDIT needs a TCP or WebSocket stream and a u32"}
		} else {
			t.credit(int64(binary.LittleEndian.Uint32(p)))
		}
	case opResolve:
		err = s.resolve(id, p)
	case opEcho:
		err = s.echo(id, p)
	case opWSClose:
		if t == nil || t.kind != "ws" || len(p) < 2 || !t.closeWS(int(binary.LittleEndian.Uint16(p)), p[2:]) {
			err = failure{invalid, "WS_CLOSE needs an open WebSocket stream, a code and a reason"}
		}
	}
	if err != nil {
		s.fail(id, err)
	}
	return nil
}

// add gives a stream its number, if it is free and there is room.
func (s *session) add(id uint32, t *stream) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.streams[id] != nil || s.requests[id] {
		return failure{invalid, "stream number in use"}
	}
	if len(s.streams) >= maxStreams {
		return failure{tooMany, "too many streams"}
	}
	s.streams[id] = t
	return nil
}

// drop lets a stream's number go; false if it had gone already.
func (s *session) drop(t *stream) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.streams[t.id] != t {
		return false
	}
	delete(s.streams, t.id)
	return true
}

// finish ends an open stream and says so, after everything it sent before.
func (s *session) finish(t *stream, code int) {
	if !s.drop(t) {
		return
	}
	t.stop()
	t.out.Lock()
	defer t.out.Unlock()
	t.over = true
	s.send(opClosed, t.id, u16(code))
}

// failOpen: a stream that could not be opened.
func (s *session) failOpen(t *stream, err error) {
	if !s.drop(t) {
		return
	}
	t.stop()
	s.noted(t.to, err)
	s.fail(t.id, err)
}

const pinged = " (ping)"

// noted keeps a destination the policy refused, for the tab. (One that could not be reached is the network's business.)
func (s *session) noted(to string, err error) {
	if code, why := told(err); code == denied {
		host := ""
		if errors.Is(err, notListed) {
			host = strings.TrimSuffix(to, pinged)
			if h, _, err := net.SplitHostPort(host); err == nil {
				host = h
			}
		}
		s.job.refuse(to, why, host)
	}
}

// targets are the addresses to try for a destination: every one of a name's looked at, those the policy refuses left out.
func (s *session) targets(ctx context.Context, a address, network string, port int) ([]netip.Addr, error) {
	found := []netip.Addr{a.ip}
	if a.name != "" {
		// (Before it is looked up: the question itself would tell the name to whoever answers for it.)
		if err := s.job.list.name(a.name, port); err != nil {
			return nil, err
		}
		ctx, done := context.WithTimeout(ctx, resolveTimeout)
		defer done()
		all, err := net.DefaultResolver.LookupNetIP(ctx, network, a.name)
		if err != nil {
			return nil, err
		}
		found = found[:0]
		seen := map[netip.Addr]bool{}
		for _, ip := range all {
			if ip = ip.Unmap(); !seen[ip] {
				seen[ip] = true
				found = append(found, ip)
			}
		}
	}
	var out []netip.Addr
	var no error
	for _, ip := range found {
		if err := s.check(ip, port, a.name); err != nil {
			no = err
		} else {
			out = append(out, ip)
		}
	}
	if len(out) == 0 {
		if no == nil {
			no = failure{notFound, "no addresses"}
		}
		return nil, no
	}
	if a.name != "" {
		s.job.list.found(a.name, out)
		s.mu.Lock()
		if len(s.names)+len(out) > namesKept {
			clear(s.names)
		}
		for _, ip := range out {
			s.names[ip] = a.name
		}
		s.mu.Unlock()
	}
	return out, nil
}

// check is the policy's word and the list's on one address, for a connection asked for by `name` if by one.
func (s *session) check(ip netip.Addr, port int, name string) error {
	if err := s.policy.check(ip, port); err != nil {
		return err
	}
	return s.job.list.number(ip, port, name)
}

// dial connects to the first address that answers, 15 seconds each.
func (s *session) dial(ctx context.Context, a address, port int) (net.Conn, error) {
	if err := s.policy.checkPort(port); err != nil {
		return nil, err
	}
	list, err := s.targets(ctx, a, "ip", port)
	if err != nil {
		return nil, err
	}
	d := net.Dialer{Timeout: connectTimeout, KeepAlive: -1}
	for _, ip := range list {
		var c net.Conn
		if c, err = d.DialContext(ctx, "tcp", netip.AddrPortFrom(ip, uint16(port)).String()); err == nil {
			return c, nil
		}
	}
	return nil, err
}

// request runs a lookup or an echo, sixteen at once at most, under a number of its own.
func (s *session) request(id uint32, work func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.streams[id] != nil || s.requests[id] {
		return failure{invalid, "request number in use"}
	}
	if len(s.requests) >= maxRequests {
		return failure{tooMany, "too many requests in progress"}
	}
	s.requests[id] = true
	go func() {
		err := work()
		s.mu.Lock()
		delete(s.requests, id)
		s.mu.Unlock()
		if err != nil && s.ctx.Err() == nil {
			s.fail(id, err)
		}
	}()
	return nil
}

func (s *session) resolve(id uint32, p []byte) error {
	network, ok := "", false
	if len(p) > 1 {
		network, ok = map[byte]string{0: "ip", 4: "ip4", 6: "ip6"}[p[0]]
	}
	if !ok {
		return failure{invalid, "bad RESOLVE"}
	}
	name, err := cleanName(p[1:])
	if err != nil {
		return err
	}
	return s.request(id, func() error {
		all, err := s.targets(s.ctx, address{name: name}, network, 0)
		if err != nil {
			s.noted(name, err)
			return err
		}
		all = all[:min(len(all), 255)]
		out := []byte{byte(len(all))}
		for _, a := range all {
			out = append(out, wire(a)...)
		}
		s.send(opResolved, id, out)
		return nil
	})
}

func (s *session) echo(id uint32, p []byte) error {
	a, rest, err := readAddress(p)
	if err != nil {
		return err
	}
	if len(rest) != 6 {
		return failure{invalid, "bad ECHO"}
	}
	wait, sequence, size := binary.LittleEndian.Uint16(rest), binary.LittleEndian.Uint16(rest[2:]), binary.LittleEndian.Uint16(rest[4:])
	return s.request(id, func() error {
		all, err := s.targets(s.ctx, a, "ip", 0)
		if err != nil {
			s.noted(a.String()+pinged, err)
			return err
		}
		for _, ip := range all {
			if !canPing(ip.Is6()) {
				continue
			}
			took, ttl, who, err := ping(ip, time.Duration(max(wait, 1))*time.Millisecond, sequence, min(int(size), 65000))
			if err != nil {
				return err
			}
			s.send(opEchoed, id, u32(int(took.Microseconds())), []byte{ttl}, wire(who))
			return nil
		}
		return failure{unsupported, "this computer does not allow ping without an administrator"}
	})
}

// connections are those open now, for the tab.
func (s *session) connections() (out []connection) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.streams {
		t.look.Lock()
		to := t.to
		if t.at.IsValid() {
			if name := s.names[t.at.Addr()]; name != "" {
				to = name + ":" + itoa(int(t.at.Port())) + " (" + t.at.Addr().String() + ")"
			}
		}
		t.look.Unlock()
		out = append(out, connection{to, t.kind, t.down.Load(), t.up.Load(), t.since.Unix()})
	}
	return
}

// endRefused ends what is open to where the policy no longer lets it go: something has just been unticked, or the list changed.
func (s *session) endRefused() {
	s.mu.Lock()
	var gone []*stream
	for _, t := range s.streams {
		t.look.Lock()
		if t.at.IsValid() && s.check(t.at.Addr(), int(t.at.Port()), t.name) != nil {
			gone = append(gone, t)
		}
		t.look.Unlock()
	}
	s.mu.Unlock()
	for _, t := range gone {
		s.finish(t, denied)
	}
}
