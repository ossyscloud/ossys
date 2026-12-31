// Package ws is one end of a WebSocket (RFC 6455): the server's end of a page's connection, and the frames either end
// sends. Written here, on the standard library, so that the program holds no more than it needs.
package ws

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	idlePing     = 30 * time.Second // a silent page is pinged this often, and given up on at the third
	frameTimeout = 30 * time.Second // between the pieces of one frame
	writeTimeout = 60 * time.Second // a page that takes nothing for this long is gone
)

// The kinds of frame.
const (
	Continuation, Text, Binary = 0, 1, 2
	CloseFrame, Ping, Pong     = 8, 9, 10
)

// ErrClosed: the connection is gone, or the other end sent a close.
var ErrClosed = errors.New("the WebSocket is closed")

// ErrDeadline: nothing came before the time given.
var ErrDeadline = errors.New("nothing came in time")

// ProtocolError is a breach of the WebSocket protocol, with the close code to answer it.
type ProtocolError struct {
	Code   int
	Reason string
}

func (e ProtocolError) Error() string { return e.Reason }

// Accept is the answer to a handshake's key.
func Accept(key string) string {
	h := sha1.Sum([]byte(key + guid))
	return base64.StdEncoding.EncodeToString(h[:])
}

// AppendFrame adds one frame to b, masked if a client sends it.
func AppendFrame(b []byte, opcode byte, fin, masked bool, payload ...[]byte) []byte {
	n := 0
	for _, p := range payload {
		n += len(p)
	}
	first, second := opcode, byte(0)
	if fin {
		first |= 0x80
	}
	if masked {
		second = 0x80
	}
	switch {
	case n < 126:
		b = append(b, first, second|byte(n))
	case n < 65536:
		b = binary.BigEndian.AppendUint16(append(b, first, second|126), uint16(n))
	default:
		b = binary.BigEndian.AppendUint64(append(b, first, second|127), uint64(n))
	}
	var key [4]byte
	if masked {
		rand.Read(key[:])
		b = append(b, key[:]...)
	}
	from := len(b)
	for _, p := range payload {
		b = append(b, p...)
	}
	if masked {
		mask(b[from:], key)
	}
	return b
}

func mask(b []byte, key [4]byte) {
	k := uint64(binary.LittleEndian.Uint32(key[:]))
	k |= k << 32
	i := 0
	for ; i+8 <= len(b); i += 8 {
		binary.LittleEndian.PutUint64(b[i:], binary.LittleEndian.Uint64(b[i:])^k)
	}
	for ; i < len(b); i++ {
		b[i] ^= key[i&3]
	}
}

// Conn is the server's end of a page's WebSocket.
type Conn struct {
	c       net.Conn
	r       *bufio.Reader
	most    int
	write   sync.Mutex
	buf     []byte
	closing bool
}

// Upgrade answers a page's handshake, whose Host, Origin and path the caller has checked. `most` is the largest message
// taken. An HTTP status other than 101 is why there is no connection.
func Upgrade(w http.ResponseWriter, r *http.Request, most int) (*Conn, int) {
	key := r.Header.Get("Sec-WebSocket-Key")
	raw, err := base64.StdEncoding.DecodeString(key)
	upgrade := false
	for _, t := range strings.Split(r.Header.Get("Connection"), ",") {
		upgrade = upgrade || strings.EqualFold(strings.TrimSpace(t), "upgrade")
	}
	if err != nil || len(raw) != 16 || !upgrade || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || r.Header.Get("Sec-WebSocket-Version") != "13" {
		return nil, http.StatusBadRequest
	}
	h, ok := w.(http.Hijacker)
	if !ok {
		return nil, http.StatusInternalServerError
	}
	c, rw, err := h.Hijack()
	if err != nil {
		return nil, http.StatusInternalServerError
	}
	c.SetDeadline(time.Time{})
	conn := &Conn{c: c, r: rw.Reader, most: most}
	if conn.put([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+Accept(key)+"\r\n\r\n")) != nil {
		c.Close()
		return nil, 0
	}
	return conn, http.StatusSwitchingProtocols
}

func (c *Conn) put(b []byte) error {
	c.c.SetWriteDeadline(time.Now().Add(writeTimeout))
	if _, err := c.c.Write(b); err != nil {
		c.c.Close()
		return ErrClosed
	}
	return nil
}

// Send sends one message, whole, made of the pieces given.
func (c *Conn) Send(opcode byte, payload ...[]byte) error {
	c.write.Lock()
	defer c.write.Unlock()
	c.buf = AppendFrame(c.buf[:0], opcode, true, false, payload...)
	return c.put(c.buf)
}

// Close says why in a close frame, once, and lets the connection go.
func (c *Conn) Close(code int, reason string) {
	c.write.Lock()
	if !c.closing {
		c.closing = true
		if len(reason) > 100 {
			reason = strings.ToValidUTF8(reason[:100], "")
		}
		c.c.SetWriteDeadline(time.Now().Add(2 * time.Second))
		c.c.Write(AppendFrame(nil, CloseFrame, true, false, binary.BigEndian.AppendUint16(nil, uint16(code)), []byte(reason)))
	}
	c.write.Unlock()
	c.c.Close()
}

func (c *Conn) full(b []byte, by time.Time) error {
	if by.IsZero() {
		by = time.Now().Add(frameTimeout)
	}
	c.c.SetReadDeadline(by)
	if _, err := io.ReadFull(c.r, b); err != nil {
		return ErrClosed
	}
	return nil
}

// first waits for a frame's first two bytes, pinging a silent page now and then.
func (c *Conn) first(by time.Time) error {
	for idle := 0; ; {
		until := by
		if by.IsZero() {
			until = time.Now().Add(idlePing)
		}
		c.c.SetReadDeadline(until)
		_, err := c.r.Peek(2)
		if err == nil {
			return nil
		}
		var late net.Error
		if !errors.As(err, &late) || !late.Timeout() {
			return ErrClosed
		}
		if !by.IsZero() {
			return ErrDeadline
		}
		if idle++; idle > 2 || c.Send(Ping) != nil {
			return ErrClosed
		}
	}
}

// Read gives the next message and whether it is text. Pings are answered and fragments joined. With a time, ErrDeadline
// once it is past.
func (c *Conn) Read(by time.Time) ([]byte, bool, error) {
	var message []byte
	kind := byte(0)
	for {
		if err := c.first(by); err != nil {
			return nil, false, err
		}
		var h [8]byte
		if err := c.full(h[:2], by); err != nil {
			return nil, false, err
		}
		fin, op, n := h[0]&0x80 != 0, h[0]&0x0f, uint64(h[1]&0x7f)
		switch {
		case h[0]&0x70 != 0:
			return nil, false, ProtocolError{1002, "reserved bits set"}
		case h[1]&0x80 == 0:
			return nil, false, ProtocolError{1002, "a page's frames must be masked"}
		case op > 10 || (op > 2 && op < 8):
			return nil, false, ProtocolError{1002, "unknown opcode"}
		case op >= 8 && (!fin || n > 125):
			return nil, false, ProtocolError{1002, "bad control frame"}
		}
		if n == 126 {
			if err := c.full(h[:2], by); err != nil {
				return nil, false, err
			}
			n = uint64(binary.BigEndian.Uint16(h[:2]))
		} else if n == 127 {
			if err := c.full(h[:8], by); err != nil {
				return nil, false, err
			}
			n = binary.BigEndian.Uint64(h[:8])
		}
		if n > uint64(c.most) || (op < 8 && uint64(len(message))+n > uint64(c.most)) {
			return nil, false, ProtocolError{1009, "message too big"}
		}
		var key [4]byte
		if err := c.full(key[:], by); err != nil {
			return nil, false, err
		}
		data := make([]byte, n)
		if err := c.full(data, by); err != nil {
			return nil, false, err
		}
		mask(data, key)
		switch op {
		case Ping:
			if c.Send(Pong, data) != nil {
				return nil, false, ErrClosed
			}
			continue
		case Pong:
			continue
		case CloseFrame:
			c.write.Lock()
			if !c.closing {
				c.closing = true
				c.put(AppendFrame(nil, CloseFrame, true, false, data[:min(len(data), 2)]))
			}
			c.write.Unlock()
			return nil, false, ErrClosed
		case Continuation:
			if kind == 0 {
				return nil, false, ProtocolError{1002, "a continuation without a message"}
			}
		default:
			if kind != 0 {
				return nil, false, ProtocolError{1002, "a message inside another"}
			}
			kind = op
		}
		if message == nil {
			message = data
		} else {
			message = append(message, data...)
		}
		if fin {
			return message, kind == Text, nil
		}
	}
}
