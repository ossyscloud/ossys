package models

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ossys-helper/internal/ws"
)

// Run as `<this> serve`, the test is a stand-in for Ollama: it says where it listens, as Ollama does, and answers /api/chat by what is asked.
func TestMain(m *testing.M) {
	if len(os.Args) < 2 || os.Args[1] != "serve" {
		os.Exit(m.Run())
	}
	l, _ := net.Listen("tcp4", os.Getenv("OLLAMA_HOST"))
	fmt.Fprintf(os.Stderr, "level=INFO msg=\"Listening on %s (version 0)\"\n", l.Addr())
	http.Serve(l, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		say := func(s string) { io.WriteString(w, s+"\n"); w.(http.Flusher).Flush() }
		switch {
		case r.URL.Path != "/api/chat":
			w.WriteHeader(404)
		case bytes.Contains(body, []byte("too much")):
			w.WriteHeader(400)
			say(`{"error":"request (9 tokens) exceeds the available context size (5 tokens), try increasing it"}`)
		case bytes.Contains(body, []byte("aloud")):
			say(`{"message":{"content":"","thinking":"hm"}}`)
			say(`{"message":{"content":"yes"},"done":true,"done_reason":"stop"}`)
		case bytes.Contains(body, []byte("slowly")): // (as one that is loaded first)
			time.Sleep(500 * time.Millisecond)
			fmt.Fprintln(os.Stderr, `level=INFO msg="llama-server started in 0.50 seconds"`)
			time.Sleep(500 * time.Millisecond)
			say(`{"message":{"content":"yes"},"done":true,"done_reason":"stop"}`)
		case bytes.Contains(body, []byte("a full card")): // (as Ollama 0.40 does: the reason is in its log alone)
			say(`{"message":{"content":"well"}}`)
			fmt.Fprintln(os.Stderr, "CUDA error: out of memory\n  current device: 0, in function f at c.cu:1\n  g(x)\nc.cu:2: CUDA error")
			say(`{"error":"an error was encountered while running the model: CUDA error"}`)
		case bytes.Contains(body, []byte("for ever")):
			say(`{"message":{"content":"on"}}`)
			<-r.Context().Done()
			os.WriteFile("ended", nil, 0o600)
		default:
			text, _ := json.Marshal(string(body))
			say(`{"message":{"content":` + string(text) + `}}`)
			say(`{"message":{"tool_calls":[{"id":"c","function":{"name":"look","arguments":{"at":"x"}}}]}}`)
			say(`{"message":{"content":""},"done":true,"done_reason":"stop","prompt_eval_count":7,"prompt_eval_cached_count":3,"prompt_eval_duration":20000000,"eval_count":5,"eval_duration":1000000000}`)
		}
	}))
}

// here makes a job whose Ollama is that stand-in, and one model whose files are of the right sizes (and empty).
func here(t *testing.T) (*Job, *model) {
	j, m := New("test", t.TempDir()), find("qwen3.5:4b")
	put := func(path string, size int64) {
		os.MkdirAll(filepath.Dir(path), 0o700)
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		f.Truncate(size)
		f.Close()
	}
	for _, f := range m.files {
		put(j.blobAt(f), f.Size)
	}
	put(j.manifestAt(m), 0)
	os.WriteFile(j.manifestAt(m), m.manifest, 0o600)
	os.MkdirAll(filepath.Dir(j.program()), 0o700)
	me, _ := os.Executable()
	if err := os.Symlink(me, j.program()); err != nil {
		t.Fatal(err)
	}
	j.Start()
	t.Cleanup(j.Stop)
	return j, m
}

type page struct {
	t *testing.T
	c net.Conn
}

func open(t *testing.T, j *Job) *page {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, _ := ws.Upgrade(w, r, 5+65536); c != nil {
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
	return p
}

func (p *page) send(op byte, id uint32, payload string) {
	p.c.Write(ws.AppendFrame(nil, ws.Binary, true, true, binary.LittleEndian.AppendUint32([]byte{op}, id), []byte(payload)))
}

func (p *page) recv() (byte, uint32, string) {
	p.t.Helper()
	p.c.SetReadDeadline(time.Now().Add(10 * time.Second))
	h := make([]byte, 2)
	if _, err := io.ReadFull(p.c, h); err != nil {
		p.t.Fatal(err)
	}
	n := int(h[1])
	if n == 126 {
		io.ReadFull(p.c, h)
		n = int(binary.BigEndian.Uint16(h))
	}
	b := make([]byte, n)
	io.ReadFull(p.c, b)
	return b[0], binary.LittleEndian.Uint32(b[1:]), string(b[5:])
}

func TestAnswers(t *testing.T) {
	j, m := here(t)
	p := open(t, j)
	hear := func(want byte, id uint32, words string) {
		t.Helper()
		if op, got, text := p.recv(); op != want || got != id || !strings.Contains(text, words) {
			t.Fatalf("%x %d %.300s, not %x %d %s", op, got, text, want, id, words)
		}
	}
	p.send(opModels, 1, "")
	hear(opListed, 1, `"qwen3.5:4b"`)
	// A model that is not loaded says so, then that it reads the question; what one thinks is no part of the answer.
	p.send(opAsk, 20, "\x00"+`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"slowly"}]}`)
	for _, w := range []string{`{"doing":"starting"}`, `{"doing":"loading"}`, `{"doing":"reading"}`, `{"text":"yes"}`} {
		hear(opPiece, 20, w)
	}
	hear(opDone, 20, `"stop"`)
	load := func(id uint32) { t.Helper(); hear(opPiece, id, "loading") } // (the stand-in never says that it holds one)
	p.send(opAsk, 21, "\x00"+`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"aloud"}]}`)
	load(21)
	for _, w := range []string{`{"thought":"hm"}`, `{"text":"yes"}`} {
		hear(opPiece, 21, w)
	}
	hear(opDone, 21, `"stop"`)
	// In two pieces. What Ollama is asked is made here: nothing cut without a word, no thinking, no other field.
	p.send(opAsk, 2, "\x01"+`{"model":"qwen3.5:4b","messages":[{"role":"user",`)
	p.send(opAsk, 2, "\x00"+`"text":"hello"}],"tools":[{"name":"look","description":"d","parameters":{}}]}`)
	load(2)
	_, _, text := p.recv()
	for _, w := range []string{`\"truncate\":false`, `\"think\":false`, `\"content\":\"hello\"`, `\"model\":\"qwen3.5:4b-words\"`, `\"num_ctx\":16384`, `\"num_predict\":8192`} {
		if !strings.Contains(text, strings.ReplaceAll(w, `\"`, `\\\"`)) && !strings.Contains(text, w) {
			t.Errorf("%s is not asked: %s", w, text)
		}
	}
	hear(opPiece, 2, `{"calls":[{"id":"c","name":"look","arguments":{"at":"x"}}]}`)
	hear(opDone, 2, `{"end":"calls","read":7,"wrote":5,"kept":3,"read_ms":20,"wrote_ms":1000}`)
	// The context OSSys sets is what the model is loaded with, and half of it the most of an answer.
	p.send(opModels, 30, "")
	hear(opListed, 30, `"context":16384`)
	p.send(opAsk, 31, "\x00"+`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"hello"}],"set":{"context":"65536"}}`)
	load(31)
	if _, _, text := p.recv(); !strings.Contains(text, `num_ctx\":65536`) || !strings.Contains(text, `num_predict\":32768`) {
		t.Errorf("the context that was set is not asked: %s", text)
	}
	p.recv()
	p.recv()
	p.send(opAsk, 3, "\x00"+`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"too much"}]}`)
	load(3)
	hear(opFailed, 3, "\x03\x00")
	// One at a time, so many waiting; stopped by a word.
	endless := "\x00" + `{"model":"qwen3.5:4b","messages":[{"role":"user","text":"for ever"}]}`
	p.send(opAsk, 4, endless)
	load(4)
	hear(opPiece, 4, `{"text":"on"}`)
	for id := uint32(5); id < 9; id++ {
		p.send(opAsk, id, endless)
	}
	for n := 0; n < 4; n++ { // (in any order)
		if op, id, text := p.recv(); (id < 8 && text != `{"doing":"waiting"}`) || (id == 8 && (op != opFailed || !strings.HasPrefix(text, "\x02\x00"))) {
			t.Fatalf("%x %d %s", op, id, text)
		}
	}
	for id := uint32(7); id > 3; id-- { // (the waiting first, so that none begins)
		p.send(opStop, id, "")
		hear(opDone, id, `"stopped"`)
	}
	// One put in the model's place is not asked.
	os.WriteFile(j.manifestAt(m), append([]byte(" "), m.manifest...), 0o600)
	p.send(opAsk, 9, endless)
	hear(opFailed, 9, "\x01\x00")
	os.WriteFile(j.manifestAt(m), m.manifest, 0o600)
	// The connection closed: the answer stops. The job turned off: Ollama ends, and its port is no longer one of ours.
	ended := filepath.Join(j.folder("home"), "ended")
	os.Remove(ended)
	p.send(opAsk, 10, endless)
	load(10)
	hear(opPiece, 10, `{"text":"on"}`)
	p.c.Close()
	for wait := 0; ; wait++ {
		if _, err := os.Stat(ended); err == nil {
			break
		} else if wait > 100 {
			t.Fatal("the answer went on")
		}
		time.Sleep(20 * time.Millisecond)
	}
	port, _ := j.engine.ports()
	c := j.engine.child
	if !j.Uses(port) || j.asked != 4 {
		t.Error("its port, or the count")
	}
	j.Stop()
	select {
	case <-c.gone:
	case <-time.After(3 * time.Second):
		t.Error("Ollama goes on with Models off")
	}
	if j.Uses(port) || j.Uses(0) {
		t.Error("a port of nobody's")
	}
	if j.space(1<<60) == nil || j.space(0) != nil {
		t.Error("the room on the disc")
	}
	// Deleted: with the last model everything beside it.
	j.Start()
	if err := j.Press("delete", m.Name); err != nil {
		t.Error(err)
	}
	for wait := 0; ; wait++ {
		if _, err := os.Stat(j.folder("models")); err != nil {
			break
		} else if wait > 100 {
			t.Fatal("not deleted")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// The graphics card's own reason is given with what to do, and is not kept for the next question.
func TestCard(t *testing.T) {
	j, _ := here(t)
	defer j.engine.down()
	ask := func(text string) error {
		_, err := j.answer(context.Background(), []byte(`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"`+text+`"}]}`), func(any) bool { return true })
		return err
	}
	if err := ask("a full card"); err == nil || !strings.Contains(err.Error(), "memory ran out") || !strings.Contains(err.Error(), "said: out of memory.") {
		t.Errorf("%v", err)
	}
	if err := ask("well"); err != nil || j.engine.cards(false) != "" {
		t.Errorf("%v", err)
	}
}

func TestRefused(t *testing.T) {
	ask := func(q string) error { _, _, err := sayable([]byte(q)); return err }
	if err := ask(`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"x","pictures":["/9j/"]}]}`); err != nil {
		t.Error(err)
	}
	// (Its settings, as listed: a context and how long to think; nothing that is not.)
	_, set, err := sayable([]byte(`{"model":"gpt-oss:120b","messages":[{"role":"user","text":"x"}],"set":{"context":"65536","thinking":"high"}}`))
	if err != nil || set["think"] != "high" || set["options"].(map[string]any)["num_ctx"] != 65536 || set["options"].(map[string]any)["num_predict"] != 32768 {
		t.Error(set, err)
	}
	for _, q := range []string{`{"context":"1"}`, `{"context":"999999999"}`, `{"thinking":"high"}`, `{"num_gpu":"1"}`, `{"context":65536}`} {
		if ask(`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"x"}],"set":`+q+`}`) == nil {
			t.Errorf("set: %s", q)
		}
	}
	for _, q := range []string{``, `[]`, `{"model":"other","messages":[{"role":"user","text":"x"}]}`, `{"model":"qwen3.5:4b","messages":[]}`,
		`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"x"}],"keep_alive":-1}`, `{"model":"qwen3.5:4b","messages":[{"role":"user","text":"x"}],"options":{}}`,
		`{"model":"qwen3.5:4b","messages":[{"role":"root","text":"x"}]}`, `{"model":"qwen3.5:4b","messages":[{"role":"user","text":"x","pictures":["R0lGODlh"]}]}`,
		`{"model":"qwen3.5:4b","messages":[{"role":"assistant","calls":[{"id":"1","name":"a","arguments":"text"}]}]}`,
		`{"model":"qwen3.5:4b","messages":[{"role":"user","text":"x"}],"tools":[{"name":"a","parameters":[]}]}`} {
		if ask(q) == nil {
			t.Errorf("taken: %s", q)
		}
	}
	// One that cannot but think is told to do so as little as it can, with room for it beside the length asked for; its thoughts go back.
	_, asked, err := sayable([]byte(`{"model":"gpt-oss:120b","most":100,"messages":[{"role":"user","text":"x"},{"role":"assistant","thought":"hm","calls":[{"id":"1","name":"a","arguments":{}}]}]}`))
	if text, _ := json.Marshal(asked); err != nil || !strings.Contains(string(text), `"think":"low"`) || !strings.Contains(string(text), `"num_predict":4196`) || !strings.Contains(string(text), `"thinking":"hm"`) {
		t.Errorf("%v %s", err, text)
	}
	// One that can is told to think when the question asks for it, with room for that; one that cannot is not asked.
	_, asked, err = sayable([]byte(`{"model":"qwen4:35b-a3b","think":true,"most":100,"messages":[{"role":"user","text":"x"}]}`))
	if text, _ := json.Marshal(asked); err != nil || !strings.Contains(string(text), `"think":true`) || !strings.Contains(string(text), `"num_predict":16384`) || !strings.Contains(string(text), `"draft_num_predict":2`) || !strings.Contains(string(text), `"num_batch":2048`) {
		t.Errorf("%v %s", err, text)
	}
	if ask(`{"model":"qwen3.5:4b","think":true,"messages":[{"role":"user","text":"x"}]}`) == nil {
		t.Error("taken: thinking, of a model that does not")
	}
	// What suits: a desktop with a card of 8 GB, a laptop with one of 4 GB, and a computer with none.
	for _, c := range []struct {
		memory, card int64
		want         string
	}{{127, 8, "qwen3.5:2b qwen3.5:4b qwen3.5:9b flint-1.1:latest qwen4:35b-a3b gpt-oss:120b"}, {63, 8, "qwen3.5:2b qwen3.5:4b qwen3.5:9b flint-1.1:latest qwen4:35b-a3b"}, {16, 4, "qwen3.5:2b qwen3.5:4b"}, {16, -1, "qwen3.5:2b qwen3.5:4b"}, {4, -1, ""}} {
		got := []string{}
		for i := range offered {
			if ok, _ := offered[i].suits(c.memory<<30, c.card<<30); ok {
				got = append(got, offered[i].Name)
			}
		}
		if strings.Join(got, " ") != c.want {
			t.Errorf("%d GB and a card of %d: %v", c.memory, c.card, got)
		}
	}
	if m := find("gpt-oss:120b"); !m.tight(64<<30) || m.tight(125<<30) || m.tight(0) {
		t.Error("which computers are too small for it")
	}
	env := strings.Join(quiet([]string{"PATH=/bin", "OLLAMA_DEBUG=2", "ollama_host=0.0.0.0", "LLAMA_ARG_X=1", "https_proxy=http://p", "NO_PROXY=*", "HOME=/u"}, "/h", "/m"), "\n") + "\n"
	for _, gone := range []string{"DEBUG=2", "0.0.0.0", "LLAMA_ARG_X", "http://p\n", "NO_PROXY", "/u\n"} {
		if strings.Contains(env, gone) {
			t.Errorf("%s goes to Ollama", gone)
		}
	}
	if !strings.Contains(env, "PATH=/bin\n") || !strings.Contains(env, "OLLAMA_NO_CLOUD=1\n") || !strings.Contains(env, "LLAMA_ARG_SPEC_TYPE=ngram-mod\n") {
		t.Error("the environment")
	}
}

func TestUnpack(t *testing.T) {
	dir := t.TempDir()
	go1 := func(n int, name string, mode os.FileMode, body string, most int64) error {
		at := filepath.Join(dir, fmt.Sprint(n, ".zip"))
		f, _ := os.Create(at)
		z := zip.NewWriter(f)
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(mode)
		w, _ := z.CreateHeader(h)
		io.WriteString(w, body)
		z.Close()
		f.Close()
		return unpack(at, filepath.Join(dir, fmt.Sprint(n)), most, func() bool { return false }, func(int64) {})
	}
	if err := go1(0, "lib/a.dll", 0o644, "whole", 5); err != nil {
		t.Error(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "0", "lib", "a.dll")); string(b) != "whole" {
		t.Error("not unpacked")
	}
	for i, name := range []string{"../a", "/a", "a/../../b", `a\..\..\b`, "C:a", "a.exe:x", "./a", "a//b"} {
		if go1(i+1, name, 0o644, "x", 5) == nil {
			t.Errorf("%s was unpacked", name)
		}
	}
	if go1(20, "a", 0o644, "longer", 5) == nil || go1(21, "a", os.ModeSymlink|0o777, "/etc", 5) == nil {
		t.Error("more than there should be, or a link")
	}
	if _, err := os.Stat(filepath.Join(dir, "a")); err == nil {
		t.Error("written outside")
	}
	// Linux's: a second name for a file beside it, and no other link.
	tarred := func(n int, to string) (*os.Root, error) {
		var b bytes.Buffer
		w := tar.NewWriter(&b)
		w.WriteHeader(&tar.Header{Name: "lib/x.so", Typeflag: tar.TypeSymlink, Linkname: to})
		w.WriteHeader(&tar.Header{Name: "lib/x.so.1", Typeflag: tar.TypeReg, Size: 2, Mode: 0o755})
		w.Write([]byte("hi"))
		w.Close()
		os.Mkdir(filepath.Join(dir, fmt.Sprint(n)), 0o700)
		root, _ := os.OpenRoot(filepath.Join(dir, fmt.Sprint(n)))
		return root, (&unpacker{root: root, left: 9, stopped: func() bool { return false }, came: func(int64) {}}).tar(tar.NewReader(&b))
	}
	if root, err := tarred(30, "./x.so.1"); err != nil {
		t.Error(err)
	} else if b, _ := root.ReadFile("lib/x.so"); string(b) != "hi" {
		t.Error("the second name")
	}
	for i, to := range []string{"../x", "/etc/passwd", "..", "x.so", "gone"} {
		if _, err := tarred(31+i, to); err == nil {
			t.Errorf("a link to %s", to)
		}
	}
}

func TestFetch(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789"), 50000)
	sum := sha256.Sum256(data)
	want := hex.EncodeToString(sum[:])
	asked := []string{}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Header.Get("Range"))
		if r.URL.Path == "/other" {
			w.Write(bytes.Repeat([]byte("x"), len(data)))
			return
		}
		if len(asked) == 1 { // (cut off in the middle)
			w.Header().Set("Content-Length", fmt.Sprint(len(data)))
			w.Write(data[:200000])
			return
		}
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
	}))
	defer s.Close()
	to := filepath.Join(t.TempDir(), "f")
	if err := fetch(context.Background(), s.URL+"/f", to, int64(len(data)), want, func(int64) {}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(to); !bytes.Equal(b, data) || len(asked) != 2 || !strings.HasPrefix(asked[1], "bytes=") || asked[1] == "bytes=0-" {
		t.Error("not gone on from where it was cut", asked)
	}
	if fetch(context.Background(), s.URL+"/other", to+"2", int64(len(data)), want, func(int64) {}) == nil {
		t.Error("another file was taken for it")
	}
	if _, err := os.Stat(to + "2.part"); err == nil {
		t.Error("what was wrong was kept")
	}
}
