package usage

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/ws"
)

type nowhere struct{ dir string }

func (n nowhere) Folder() (string, error) { return n.dir, nil }
func (n nowhere) Store() (string, error)  { return n.dir, nil }
func (nowhere) Usage(bool) *helper.Usage  { return &helper.Usage{} }
func (nowhere) LoginStart() (bool, bool)  { return false, false }
func (nowhere) SetLoginStart(bool) error  { return nil }
func (nowhere) Asked()                    {}

// The job in the app itself: two sites are paired with it, and only one of them has a yes for Usage.
func TestUsage(t *testing.T) {
	const origin = "https://a.example"
	dir := t.TempDir()
	site := func(token, job string) map[string]any {
		return map[string]any{"id": token, "origin": origin, "hash": helper.TokenHash(token), "jobs": []string{job}}
	}
	kept, _ := json.Marshal(map[string]any{"version": 1, "jobs": map[string]any{"usage": map[string]any{"on": true}}, "sites": []any{site("one", "models"), site("two", "usage")}})
	os.WriteFile(filepath.Join(dir, "settings.json"), kept, 0o600)
	var looks, cards atomic.Int32
	job := New("test", func(wanted bool) *helper.Usage {
		u := &helper.Usage{CPU: 40, Threads: 8, Memory: 16, Used: 4, Cards: []helper.Card{}}
		looks.Add(1)
		if wanted {
			cards.Add(1)
			u.Cards = append(u.Cards, helper.Card{Name: "A card", Busy: 70, Memory: 8, Used: 2})
		}
		return u
	})
	app, err := helper.New("test", 0, 8, nowhere{dir}, job)
	if err != nil {
		t.Fatal(err)
	}
	ctx, end := context.WithCancel(context.Background())
	defer end()
	ports := make(chan int, 1)
	go app.Listen(ctx, func(p int) { ports <- p })
	port := <-ports

	send := func(c net.Conn, op byte, payload string) {
		c.Write(ws.AppendFrame(nil, ws.Binary, true, true, []byte{op, 0, 0, 0, 0}, []byte(payload)))
	}
	recv := func(c net.Conn) (byte, string) {
		t.Helper()
		c.SetReadDeadline(time.Now().Add(10 * time.Second))
		h := make([]byte, 2)
		if _, err := io.ReadFull(c, h); err != nil {
			t.Fatal(err)
		}
		n := int(h[1])
		if n == 126 {
			io.ReadFull(c, h)
			n = int(binary.BigEndian.Uint16(h))
		}
		b := make([]byte, n)
		io.ReadFull(c, b)
		return b[0], string(b[min(5, n):])
	}
	open := func(token string) net.Conn {
		c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		fmt.Fprintf(c, "GET /ossys-usage/1 HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nOrigin: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n", port, origin)
		for head := []byte{}; !bytes.HasSuffix(head, []byte("\r\n\r\n")); {
			b := make([]byte, 1)
			if _, err := c.Read(b); err != nil {
				t.Fatal(err)
			}
			head = append(head, b...)
		}
		send(c, helper.OpHello, "\x01"+token)
		return c
	}

	if op, why := recv(open("one")); op != helper.OpError || why[0] != 7 || !strings.Contains(why, "may not use Usage") {
		t.Errorf("without its yes: %x %q", op, why)
	}
	c := open("two")
	if op, _ := recv(c); op != opWelcome {
		t.Fatalf("no WELCOME: %x", op)
	}
	time.Sleep(every + every/2)
	if looks.Load() != 0 {
		t.Error("measured before it was asked")
	}
	send(c, opAsk, `{"cards":false}`)
	for range 2 {
		if op, s := recv(c); op != opSample || s != `{"cpu":40,"threads":8,"memory":16,"used":4,"cards":[]}` {
			t.Errorf("a sample: %x %s", op, s)
		}
	}
	if cards.Load() != 0 {
		t.Error("the cards were measured though nobody asked")
	}
	send(c, opAsk, `{"cards":true}`)
	if _, s := recv(c); !strings.Contains(s, `"busy":70`) {
		t.Errorf("no card: %s", s)
	}
	// Turned off: the connection is told so and ends, and nothing is measured any more.
	app.Turn("usage", false)
	op, why := recv(c)
	for op == opSample {
		op, why = recv(c)
	}
	if op != helper.OpError || why[0] != 14 {
		t.Errorf("turned off: %x %q", op, why)
	}
	was := looks.Load()
	time.Sleep(every + every/2)
	if looks.Load() != was {
		t.Error("measured with no connection")
	}
	if op, why := recv(open("two")); op != helper.OpError || why[0] != 14 {
		t.Errorf("while it is off: %x %q", op, why)
	}
}
