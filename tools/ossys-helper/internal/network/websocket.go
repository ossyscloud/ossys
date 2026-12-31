package network

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"ossys-helper/internal/ws"
)

const (
	messageMost   = 16 << 20 // a program's WebSocket: the largest message from the server
	handshakeMost = 16384
	closeWait     = 5 * time.Second
)

// Headers the handshake makes itself, which a program may not set.
var handshakes = map[string]bool{"Host": true, "Connection": true, "Upgrade": true, "Sec-Websocket-Key": true, "Sec-Websocket-Version": true,
	"Sec-Websocket-Extensions": true, "Sec-Websocket-Protocol": true, "Sec-Websocket-Accept": true, "Content-Length": true, "Transfer-Encoding": true}

func token(s string) bool {
	return s != "" && !strings.ContainsFunc(s, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || strings.ContainsRune("!#$%&'*+-.^_`|~", r))
	})
}

// client is the client's end of a program's WebSocket.
type client struct {
	c       net.Conn
	r       *bufio.Reader
	write   sync.Mutex
	closing bool
	done    sync.Once
}

func (c *client) frame(opcode byte, fin bool, payload ...[]byte) error {
	c.write.Lock()
	defer c.write.Unlock()
	_, err := c.c.Write(ws.AppendFrame(nil, opcode, fin, true, payload...))
	return err
}

// close sends a close frame, the first time; false after that.
func (c *client) close(payload []byte) bool {
	c.write.Lock()
	defer c.write.Unlock()
	if c.closing {
		return false
	}
	c.closing = true
	c.c.SetWriteDeadline(time.Now().Add(closeWait))
	c.c.Write(ws.AppendFrame(nil, ws.CloseFrame, true, true, payload))
	return true
}

func (s *session) openWS(id uint32, p []byte) error {
	var ask struct {
		URL       string      `json:"url"`
		Protocols []string    `json:"protocols"`
		Headers   [][2]string `json:"headers"`
	}
	bad := failure{invalid, "bad OPEN_WS"}
	if json.Unmarshal(p, &ask) != nil {
		return bad
	}
	u, err := url.Parse(ask.URL)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Hostname() == "" || u.Fragment != "" {
		return failure{invalid, "not a ws: or wss: URL"}
	}
	seen := map[string]bool{}
	for _, x := range ask.Protocols {
		if !token(x) || seen[x] {
			return bad
		}
		seen[x] = true
	}
	for _, h := range ask.Headers {
		if !token(h[0]) || handshakes[textproto.CanonicalMIMEHeaderKey(h[0])] || strings.ContainsAny(h[1], "\r\n\x00") {
			return failure{invalid, "a header that may not be set"}
		}
	}
	port := 80
	if u.Scheme == "wss" {
		port = 443
	}
	usual := port
	if u.Port() != "" {
		if port, err = strconv.Atoi(u.Port()); err != nil || port < 1 || port > 65535 {
			return bad
		}
	}
	a := address{name: u.Hostname()}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil {
		a = address{ip: ip}
	} else if _, err := cleanName([]byte(a.name)); err != nil {
		return err
	}
	t := s.stream(id, "ws", shown(a.String(), port))
	t.name = a.name
	if err := s.add(id, t); err != nil {
		return err
	}
	go func() {
		ctx, done := context.WithTimeout(t.ctx, 3*connectTimeout)
		defer done()
		c, err := s.dial(ctx, a, port)
		if err != nil {
			s.failOpen(t, err)
			return
		}
		if !t.have(c) {
			return
		}
		if err := s.check(t.at.Addr(), port, t.name); err != nil {
			s.failOpen(t, err)
			return
		}
		c.SetDeadline(time.Now().Add(connectTimeout))
		if u.Scheme == "wss" {
			secure := tls.Client(c, &tls.Config{ServerName: u.Hostname(), NextProtos: []string{"http/1.1"}})
			if err := secure.HandshakeContext(ctx); err != nil {
				s.failOpen(t, failure{failed, "TLS: " + err.Error()})
				return
			}
			c = secure
		}
		host := u.Hostname()
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		if port != usual {
			host += ":" + itoa(port)
		}
		w := &client{c: c, r: bufio.NewReaderSize(c, handshakeMost)}
		chosen, err := w.handshake(u.RequestURI(), host, ask.Protocols, ask.Headers)
		if err != nil {
			s.failOpen(t, err)
			return
		}
		c.SetDeadline(time.Time{})
		t.mu.Lock()
		t.ws, t.opened = w, true
		t.mu.Unlock()
		said, _ := json.Marshal(map[string]string{"protocol": chosen, "extensions": ""})
		if !t.tell(opWSOpened, said) {
			return
		}
		go t.writeWS()
		t.readWS()
	}()
	return nil
}

func (c *client) handshake(target, host string, protocols []string, headers [][2]string) (string, error) {
	var raw [16]byte
	rand.Read(raw[:])
	key := base64.StdEncoding.EncodeToString(raw[:])
	var b bytes.Buffer
	b.WriteString("GET " + target + " HTTP/1.1\r\nHost: " + host + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n")
	if len(protocols) > 0 {
		b.WriteString("Sec-WebSocket-Protocol: " + strings.Join(protocols, ", ") + "\r\n")
	}
	for _, h := range headers {
		b.WriteString(h[0] + ": " + h[1] + "\r\n")
	}
	b.WriteString("\r\n")
	if _, err := c.c.Write(b.Bytes()); err != nil {
		return "", err
	}
	var head []byte
	for !bytes.HasSuffix(head, []byte("\r\n\r\n")) {
		line, err := c.r.ReadSlice('\n')
		if head = append(head, line...); err != nil || len(head) > handshakeMost {
			return "", failure{reset, "the server's answer to the opening handshake was cut short or too long"}
		}
	}
	r, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(head)), nil)
	if err != nil {
		return "", failure{refused, "the server's answer is not a WebSocket's"}
	}
	one := func(name string) string { return strings.Join(r.Header.Values(name), ", ") }
	chosen := one("Sec-WebSocket-Protocol")
	offered := chosen == ""
	for _, p := range protocols {
		offered = offered || p == chosen
	}
	switch {
	case r.StatusCode != http.StatusSwitchingProtocols:
		return "", failure{refused, "the server did not take the WebSocket: " + r.Status[:min(len(r.Status), 100)]}
	case !strings.EqualFold(one("Upgrade"), "websocket") || !strings.Contains(strings.ToLower(one("Connection")), "upgrade") || one("Sec-WebSocket-Accept") != ws.Accept(key):
		return "", failure{refused, "the server's answer is not a WebSocket's"}
	case one("Sec-WebSocket-Extensions") != "":
		return "", failure{refused, "the server chose an extension that was not offered"}
	case !offered:
		return "", failure{refused, "the server chose a subprotocol that was not offered"}
	}
	return chosen, nil
}

// endWS: the WebSocket has ended: WS_CLOSED, then CLOSED, after every piece before it.
func (t *stream) endWS(code int, reason string, clean bool) {
	t.ws.done.Do(func() {
		how := byte(0)
		if clean {
			how = 1
		}
		if len(reason) > 123 {
			reason = reason[:123]
		}
		t.tell(opWSClosed, u16(code), []byte{how}, []byte(strings.ToValidUTF8(reason, "")))
		t.s.finish(t, 0)
	})
}

func (t *stream) breach(code int, why string) {
	t.ws.close(append(binary.BigEndian.AppendUint16(nil, uint16(code)), why...))
	t.endWS(code, why, false)
}

// readWS brings the server's messages to OSSys, read no faster than its credit allows.
func (t *stream) readWS() {
	c := t.ws
	buf := make([]byte, maxPayload)
	inside, size, flag := false, uint64(0), byte(0)
	for {
		var h [8]byte
		if _, err := io.ReadFull(c.r, h[:2]); err != nil {
			break
		}
		fin, op, n := h[0]&0x80 != 0, h[0]&0x0f, uint64(h[1]&0x7f)
		if h[0]&0x70 != 0 || h[1]&0x80 != 0 || op > 10 || (op > 2 && op < 8) || (op >= 8 && (!fin || n > 125)) {
			t.breach(1002, "the server broke the WebSocket protocol")
			return
		}
		var err error
		if n == 126 {
			_, err = io.ReadFull(c.r, h[:2])
			n = uint64(binary.BigEndian.Uint16(h[:2]))
		} else if n == 127 {
			_, err = io.ReadFull(c.r, h[:8])
			n = binary.BigEndian.Uint64(h[:8])
		}
		if err != nil {
			break
		}
		if op >= 8 {
			data := make([]byte, n)
			if _, err := io.ReadFull(c.r, data); err != nil {
				break
			}
			if op == ws.Ping {
				c.frame(ws.Pong, true, data)
			} else if op == ws.CloseFrame {
				code, reason := 1005, ""
				if len(data) >= 2 {
					code, reason = int(binary.BigEndian.Uint16(data)), string(data[2:])
				}
				c.close(data[:min(len(data), 2)])
				t.endWS(code, reason, true)
				return
			}
			continue
		}
		if (op == ws.Continuation) != inside {
			t.breach(1002, "the server broke the WebSocket protocol")
			return
		}
		if !inside {
			inside, size, flag = true, 0, 0
			if op == ws.Binary {
				flag = wsBinary
			}
		}
		if n > messageMost || size+n > messageMost {
			t.breach(1009, "a message from the server is larger than 16 MiB")
			return
		}
		size += n
		for left := int(n); ; {
			most := t.room(int64(1 + min(left, 1)))
			if most == 0 {
				return
			}
			some := min(left, most-1)
			if _, err := io.ReadFull(c.r, buf[:some]); err != nil {
				t.endWS(1006, "", false)
				return
			}
			left -= some
			last := left == 0 && fin
			f := flag
			if !last {
				f |= wsMore
			}
			if some > 0 || last {
				t.spent(1 + some)
				t.moved(some, 0)
				if !t.tell(opRData, []byte{f}, buf[:some]) {
					return
				}
			}
			if left == 0 {
				break
			}
		}
		inside = !fin
	}
	t.endWS(1006, "", false)
}

func (t *stream) closeWS(code int, reason []byte) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.opened {
		return false
	}
	t.queue = append(t.queue, piece{code: max(code, 1), data: reason[:min(len(reason), 123)]})
	t.change.Broadcast()
	return true
}

func (t *stream) writeWS() {
	owed, inside := 0, false
	for {
		p, ok := t.next()
		if !ok {
			return
		}
		if p.code != 0 {
			if t.ws.close(append(binary.BigEndian.AppendUint16(nil, uint16(p.code)), p.data...)) {
				time.AfterFunc(closeWait, func() { t.endWS(1006, "the server did not answer the close", false) })
			}
			continue
		}
		t.ws.write.Lock()
		closing := t.ws.closing
		t.ws.write.Unlock()
		if closing {
			continue
		}
		op := byte(ws.Text)
		if inside {
			op = ws.Continuation
		} else if p.flags&wsBinary != 0 {
			op = ws.Binary
		}
		inside = p.flags&wsMore != 0
		if err := t.ws.frame(op, !inside, p.data); err != nil {
			t.endWS(1006, "", false)
			return
		}
		t.moved(0, len(p.data))
		t.repay(&owed, p.size)
	}
}
