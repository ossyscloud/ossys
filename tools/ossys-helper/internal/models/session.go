package models

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/ws"
)

// The job's protocol, version 1 (MODELS.md has it for the other side). Frames as the relay's: an operation, a question's number
// (4 bytes, little-endian), a payload.
const (
	opModels, opAsk, opStop = 0x10, 0x11, 0x12

	opWelcome, opListed, opPiece, opDone, opFailed = 0x81, 0x90, 0x91, 0x92, 0x93

	notHere, busy, tooLong, invalid, failed = 1, 2, 3, 4, 5 // why a question has no answer

	askMost     = 8 << 20 // bytes of a question, pictures and all
	asksEach    = 4       // questions of one connection's at once
	asksMost    = 6       // and of all, one being answered and the others waiting
	messageMost = 2000
	toolMost    = 100
	pictureMost = 20
	thinkMost   = 4096
)

type refusal struct {
	code int
	why  string
}

func (r refusal) Error() string { return r.why }

// question is what may be asked. A word that is not here is refused, not passed on.
type question struct {
	Model    string    `json:"model"`
	Most     int       `json:"most"` // tokens of the answer; 0: as many as fit
	Messages []message `json:"messages"`
	Tools    []tool    `json:"tools"`
	Think    bool      `json:"think"` // first, where the model can: a better answer, and a later one
	// (of the model's options, by name; what is not here is as the app has it)
	Set map[string]string `json:"set"`
}

type message struct {
	Role     string   `json:"role"` // system, user, assistant, tool
	Text     string   `json:"text"`
	Thought  string   `json:"thought"`  // what the assistant thought before its calls, as it was given
	Pictures []string `json:"pictures"` // base64 of a JPEG or a PNG
	Calls    []call   `json:"calls"`    // what the assistant asked for
	Call     string   `json:"call"`     // of a tool's: which it answers
	Tool     string   `json:"tool"`
}

type call struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type session struct {
	job  *Job
	ws   *ws.Conn
	ctx  context.Context
	end  context.CancelFunc
	mu   sync.Mutex
	asks map[uint32]*asking
	all  sync.WaitGroup
}

type asking struct {
	body []byte
	stop context.CancelFunc // nil while it is still coming
}

func newSession(j *Job, c *ws.Conn, life context.Context) *session {
	ctx, end := context.WithCancel(life)
	return &session{job: j, ws: c, ctx: ctx, end: end, asks: map[uint32]*asking{}}
}

func (s *session) send(op byte, id uint32, payload []byte) bool {
	s.job.up.Add(uint64(len(payload)))
	if s.ws.Send(ws.Binary, binary.LittleEndian.AppendUint32([]byte{op}, id), payload) != nil {
		s.end()
		return false
	}
	return true
}

func (s *session) say(op byte, id uint32, what any) bool {
	text, _ := json.Marshal(what)
	return s.send(op, id, text)
}

func (s *session) breach(why string) {
	s.ws.Send(ws.Binary, []byte{helper.OpError, 0, 0, 0, 0}, helper.ErrorPayload(8, why))
	s.ws.Close(1002, why)
}

// run is a connection's life. When it ends, for whatever reason, so do its answers.
func (s *session) run() {
	defer func() {
		s.end()
		s.all.Wait()
		s.mu.Lock()
		for id := range s.asks {
			s.drop(id)
		}
		s.mu.Unlock()
	}()
	if !s.say(opWelcome, 0, map[string]any{"version": 1, "name": helper.Name + " " + s.job.version}) {
		return
	}
	for {
		m, text, err := s.ws.Read(time.Time{})
		if err != nil {
			return
		}
		s.job.down.Add(uint64(len(m)))
		if text || len(m) < 5 {
			s.breach("not a frame")
			return
		}
		id, payload := binary.LittleEndian.Uint32(m[1:]), m[5:]
		switch m[0] {
		case opModels:
			s.all.Add(1)
			go func() {
				defer s.all.Done()
				s.say(opListed, id, s.job.listed(s.ctx))
			}()
		case opAsk:
			if len(payload) < 1 {
				s.breach("an ASK without its first byte")
				return
			}
			s.take(id, payload[0]&1 != 0, payload[1:])
		case opStop:
			s.mu.Lock()
			if a := s.asks[id]; a != nil && a.stop != nil {
				a.stop()
			} else if a != nil {
				s.drop(id)
			}
			s.mu.Unlock()
		default:
			s.breach("an operation this job does not have")
			return
		}
	}
}

func (j *Job) listed(ctx context.Context) any {
	type one struct {
		Name     string `json:"name"`
		Title    string `json:"title"`
		Maker    string `json:"maker"`
		Size     int64  `json:"size"`
		Context  int    `json:"context"`
		Tools    bool   `json:"tools"`
		Pictures bool   `json:"pictures"`
		Thinks   bool   `json:"thinks"`

		Options []option `json:"options"`
	}
	list, ollama := []one{}, j.hasOllama()
	for i := range offered {
		if m := &offered[i]; ollama && j.has(m) {
			list = append(list, one{m.Name, m.Title, m.Maker, m.Size, m.Context, m.Tools, m.Pictures, m.Thinks, m.options()})
		}
	}
	return map[string]any{"ollama": ollama, "models": list, "loaded": j.engine.loaded(ctx)}
}

// drop forgets a question, and gives its place back. Called with the lock.
func (s *session) drop(id uint32) {
	delete(s.asks, id)
	s.job.mu.Lock()
	s.job.asks--
	s.job.mu.Unlock()
}

// take adds a piece of a question, and with the last begins to answer it.
func (s *session) take(id uint32, more bool, piece []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fail := func(code int, why string) { s.send(opFailed, id, helper.ErrorPayload(code, why)) }
	a := s.asks[id]
	if a == nil {
		s.job.mu.Lock()
		full := len(s.asks) >= asksEach || s.job.asks >= asksMost
		if !full {
			s.job.asks++
		}
		s.job.mu.Unlock()
		if full {
			fail(busy, "too many questions are waiting already")
			return
		}
		a = &asking{}
		s.asks[id] = a
	}
	if a.stop != nil {
		fail(invalid, "that question is being answered")
		return
	}
	if len(a.body)+len(piece) > askMost {
		s.drop(id)
		fail(tooLong, "the question is larger than 8 MB")
		return
	}
	a.body = append(a.body, piece...)
	if more {
		return
	}
	ctx, stop := context.WithCancel(s.ctx)
	a.stop = stop
	body := a.body
	a.body = nil
	s.all.Add(1)
	go func() {
		defer s.all.Done()
		defer stop()
		done, err := s.job.answer(ctx, body, func(p any) bool { return s.say(opPiece, id, p) })
		s.mu.Lock()
		s.drop(id)
		s.mu.Unlock()
		var r refusal
		switch {
		case err == nil:
			s.say(opDone, id, done)
		case s.ctx.Err() != nil: // (nobody is there to be told)
		case ctx.Err() != nil:
			s.say(opDone, id, ending{End: "stopped"})
		case errors.As(err, &r):
			s.send(opFailed, id, helper.ErrorPayload(r.code, r.why))
		default:
			s.send(opFailed, id, helper.ErrorPayload(failed, err.Error()))
		}
	}()
}

type ending struct {
	End   string `json:"end"` // stop, length, calls, stopped
	Read  int    `json:"read"`
	Wrote int    `json:"wrote"`
	// Of what was read, how much was still there from before; and how long the rest and the writing took, in milliseconds (0.2.9).
	Kept    int   `json:"kept"`
	ReadMs  int64 `json:"read_ms"`
	WroteMs int64 `json:"wrote_ms"`
}

// sayable makes of a question what Ollama is asked: every field of it is made here.
func sayable(body []byte) (*model, map[string]any, error) {
	bad := func(why string) (*model, map[string]any, error) { return nil, nil, refusal{invalid, why} }
	var q question
	d := json.NewDecoder(bytes.NewReader(body))
	d.DisallowUnknownFields()
	if err := d.Decode(&q); err != nil || d.More() {
		return bad("the question is not in this protocol's words")
	}
	m := find(q.Model)
	switch {
	case m == nil:
		return bad("there is no such model")
	case len(q.Messages) == 0 || len(q.Messages) > messageMost:
		return bad("a question has 1 to 2,000 messages")
	case len(q.Tools) > toolMost:
		return bad("too many tools")
	case len(q.Tools) > 0 && !m.Tools:
		return bad("this model uses no tools")
	case q.Think && !m.Thinks:
		return bad("this model does not think first when it is asked to")
	case q.Most < 0:
		return bad("a length that is not one")
	}
	object := func(r json.RawMessage) bool {
		var o map[string]any
		return json.Unmarshal(r, &o) == nil && o != nil
	}
	messages, pictures := []map[string]any{}, 0
	for _, x := range q.Messages {
		if x.Role != "system" && x.Role != "user" && x.Role != "assistant" && x.Role != "tool" {
			return bad("a message of nobody's")
		}
		one := map[string]any{"role": x.Role, "content": x.Text}
		if pictures += len(x.Pictures); len(x.Pictures) > 0 {
			if !m.Pictures || pictures > pictureMost {
				return bad("too many pictures, or a model that takes none")
			}
			for _, p := range x.Pictures {
				b, err := base64.StdEncoding.DecodeString(p)
				if err != nil || !(bytes.HasPrefix(b, []byte("\xff\xd8\xff")) || bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n"))) {
					return bad("a picture that is neither a JPEG nor a PNG")
				}
			}
			one["images"] = x.Pictures
		}
		if len(x.Calls) > 0 {
			calls := []any{}
			for i, c := range x.Calls {
				if !object(c.Arguments) {
					return bad("a call whose arguments are not an object")
				}
				calls = append(calls, map[string]any{"id": c.ID, "function": map[string]any{"index": i, "name": c.Name, "arguments": c.Arguments}})
			}
			one["tool_calls"] = calls
		}
		if x.Thought != "" && x.Role == "assistant" {
			one["thinking"] = x.Thought
		}
		if x.Role == "tool" {
			one["tool_call_id"], one["tool_name"] = x.Call, x.Tool
		}
		messages = append(messages, one)
	}
	holds, think := m.Context, m.think
	options := m.options()
	for name, to := range q.Set {
		i := slices.IndexFunc(options, func(o option) bool { return o.Name == name })
		if i < 0 || !slices.ContainsFunc(options[i].Values, func(v value) bool { return v.Value == to }) {
			return bad("this model has no such setting")
		}
		if name == "context" {
			holds, _ = strconv.Atoi(to)
		} else {
			think = to
		}
	}
	most := holds / 2
	if q.Most > 0 {
		most = min(most, q.Most)
	}
	// (What does not fit is an error, never a conversation cut without a word; and it does not think first, so that it begins to answer at
	// once. One that cannot help it thinks as little as it can, and what it thinks is not counted in the length asked for.)
	if q.Think && m.Thinks {
		think, most = true, holds/2
	} else if think == nil {
		think = false
	} else if think != m.think {
		most = holds / 2
	} else {
		most = min(most+thinkMost, holds/2)
	}
	ask := map[string]any{"model": m.Name, "messages": messages, "stream": true, "think": think, "truncate": false, "shift": false,
		"options": map[string]any{"num_ctx": holds, "num_predict": most}}
	if m.draft > 0 {
		ask["options"].(map[string]any)["draft_num_predict"] = m.draft
	}
	if m.batch > 0 { // (only here: Ollama passes over the setting of llama-server's own)
		ask["options"].(map[string]any)["num_batch"] = m.batch
	}
	if len(q.Tools) > 0 {
		tools := []any{}
		for _, t := range q.Tools {
			if t.Name == "" || !object(t.Parameters) {
				return bad("a tool without a name, or whose parameters are not an object")
			}
			tools = append(tools, map[string]any{"type": "function", "function": map[string]any{"name": t.Name, "description": t.Description, "parameters": t.Parameters}})
		}
		ask["tools"] = tools
	}
	return m, ask, nil
}

func pictures(ask map[string]any) bool {
	return slices.ContainsFunc(ask["messages"].([]map[string]any), func(m map[string]any) bool { return m["images"] != nil })
}

func (j *Job) answer(ctx context.Context, body []byte, piece func(any) bool) (*ending, error) {
	m, ask, err := sayable(body)
	if err != nil {
		return nil, err
	}
	if len(j.turn) > 0 {
		piece(map[string]string{"doing": "waiting"})
	}
	select {
	case j.turn <- struct{}{}:
		defer func() { <-j.turn }()
	case <-ctx.Done():
		return nil, errStopped
	}
	if !j.hasOllama() || !j.has(m) {
		return nil, refusal{notHere, m.Title + " is not here: get it in " + helper.Name + ", under Models"}
	}
	// (What it is started with, for a card that it barely fits: what is kept of the conversation in half the bytes, and, where it is loaded
	// without the part for pictures, half a gigabyte of the card left free in place of one.)
	set := []string{"OLLAMA_KV_CACHE_TYPE=q8_0"}
	if m.words != nil && !pictures(ask) {
		if ask["model"], err = j.forWords(m); err != nil {
			return nil, err
		}
	}
	if m.words == nil || !pictures(ask) {
		set = append(set, "LLAMA_ARG_FIT_TARGET=512")
	}
	defer j.now(m, "")
	began := j.begins(ctx, m, ask["model"].(string), ask["options"].(map[string]any)["num_ctx"].(int), piece)
	defer began()
	at, err := j.engine.up(ctx, j.program(), j.folder("home"), j.folder("models"), set...)
	if err != nil {
		return nil, err
	}
	j.engine.cards(true)
	text, _ := json.Marshal(ask)
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, at+"/api/chat", bytes.NewReader(text))
	if err != nil {
		return nil, err
	}
	r.Header.Set("Content-Type", "application/json")
	a, err := local.Do(r)
	if err != nil {
		return nil, j.broke(ctx, m, "Ollama ended before it answered")
	}
	defer a.Body.Close()
	began()
	type said struct {
		Message struct {
			Thinking string `json:"thinking"`
			Content  string `json:"content"`
			Calls    []struct {
				ID       string `json:"id"`
				Function struct {
					Name      string          `json:"name"`
					Arguments json.RawMessage `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"message"`
		Error  string `json:"error"`
		Done   bool   `json:"done"`
		Reason string `json:"done_reason"`
		Read   int    `json:"prompt_eval_count"`
		Kept   int    `json:"prompt_eval_cached_count"`
		ReadIn int64  `json:"prompt_eval_duration"`
		Wrote  int    `json:"eval_count"`
		WrotIn int64  `json:"eval_duration"`
	}
	in := bufio.NewReaderSize(a.Body, 65536)
	called := false
	for {
		line, err := in.ReadBytes('\n')
		var x said
		if len(line) > 0 && json.Unmarshal(line, &x) != nil {
			return nil, errors.New("Ollama answered something else than was expected")
		}
		if x.Error != "" || (a.StatusCode != http.StatusOK && len(line) > 0) {
			if strings.Contains(x.Error, "CUDA error") {
				return nil, j.broke(ctx, m, x.Error)
			}
			return nil, trouble(m, x.Error)
		}
		if x.Message.Thinking != "" { // (never as the answer: a word of its own)
			j.now(m, "thinking")
			if !piece(map[string]string{"thought": x.Message.Thinking}) {
				return nil, errStopped
			}
		}
		if x.Message.Content != "" {
			j.now(m, "answering")
			if !piece(map[string]string{"text": x.Message.Content}) {
				return nil, errStopped
			}
		}
		if len(x.Message.Calls) > 0 {
			calls := []call{}
			for _, c := range x.Message.Calls {
				calls = append(calls, call{c.ID, c.Function.Name, c.Function.Arguments})
			}
			called = true
			if !piece(map[string]any{"calls": calls}) {
				return nil, errStopped
			}
		}
		if x.Done {
			end := &ending{End: "stop", Read: x.Read, Wrote: x.Wrote, Kept: x.Kept, ReadMs: x.ReadIn / 1e6, WroteMs: x.WrotIn / 1e6}
			if x.Reason == "length" {
				end.End = "length"
			} else if called {
				end.End = "calls"
			}
			per := func(n int, in int64) float64 {
				if n <= 0 || in <= 0 {
					return 0
				}
				return float64(n) * 1e9 / float64(in)
			}
			j.mu.Lock()
			j.asked++
			j.last = &rate{m.Title, per(x.Read-x.Kept, x.ReadIn), per(x.Wrote, x.WrotIn)}
			j.mu.Unlock()
			return end, nil
		}
		if err == io.EOF {
			return nil, j.broke(ctx, m, "Ollama broke off before the end of the answer")
		}
		if err != nil {
			return nil, j.broke(ctx, m, "Ollama ended in the middle of the answer")
		}
	}
}

// now is what is being done with a question, for the tab: "" for nothing.
func (j *Job) now(m *model, doing string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.doing = nil; doing != "" {
		j.doing = &doings{m.Name, doing}
	}
}

// begins says what is done until the answer begins: Ollama is started, the model `as` that name is loaded (minutes, for a large one), the
// question is read. What it gives ends that, and is called before anything else is said.
func (j *Job) begins(ctx context.Context, m *model, as string, holds int, piece func(any) bool) func() {
	before, l := j.engine.loadings(), j.engine.loaded(ctx)
	if l != nil && l.as == as && (l.Holds == 0 || l.Holds == holds) { // (with another context it is loaded again)
		before--
	}
	ctx, stop := context.WithCancel(ctx)
	over, last := make(chan struct{}), ""
	say := func() {
		now := "reading"
		if j.engine.loadings() == before {
			if now = "loading"; j.engine.at() == "" {
				now = "starting"
			}
		}
		if now != last {
			last = now
			j.now(m, now)
			piece(map[string]string{"doing": now})
		}
	}
	say() // (the first before the model is asked, so that no answer comes before it)
	go func() {
		defer close(over)
		for last != "reading" {
			select {
			case <-ctx.Done():
				return
			case <-time.After(100 * time.Millisecond):
				say()
			}
		}
	}()
	return func() { stop(); <-over }
}

// broke is why an answer broke off: the graphics card's error, if it had one (its line may come a moment after), or else `said`.
func (j *Job) broke(ctx context.Context, m *model, said string) error {
	for range 10 {
		if why := j.engine.cards(false); why != "" {
			return refusal{failed, carding(m, why)}
		}
		select {
		case <-ctx.Done():
			return errStopped
		case <-time.After(50 * time.Millisecond):
		}
	}
	return errors.New(said)
}

// carding puts an error of an NVIDIA card's driver in plain words, with the driver's own.
func carding(m *model, why string) string {
	low, then := strings.ToLower(why), "ask again, which loads the model anew; if it comes back, restart the computer or bring the card's driver up to date"
	what := "the graphics card failed while " + m.Title + " was at work"
	switch {
	case strings.Contains(low, "out of memory"):
		what = "the graphics card's memory ran out while " + m.Title + " was at work"
		then = "close other programs that use the card (games, video, other browser windows), or choose a smaller \"How much it can hold\" for this model in Configure, under Angus"
	case strings.Contains(low, "launch failure"), strings.Contains(low, "illegal"), strings.Contains(low, "launch timed out"), strings.Contains(low, "unknown error"), strings.Contains(low, "device"):
		what = "the graphics card stopped, or its driver started again, while " + m.Title + " was at work"
	}
	return what + ". CUDA, NVIDIA's part of the driver, said: " + strings.TrimRight(why, ". ") + ". What to do: " + then
}

// trouble puts Ollama's error in words of this app's, with its own where they may help. (They are of the model and the computer: it
// does not write a question back.)
func trouble(m *model, said string) error {
	low := strings.ToLower(said)
	switch {
	case strings.Contains(low, "context") && (strings.Contains(low, "exceed") || strings.Contains(low, "length") || strings.Contains(low, "size")), strings.Contains(low, "too long"):
		return refusal{tooLong, "that is more than " + m.Title + " can take at once"}
	case strings.Contains(low, "more system memory"), strings.Contains(low, "out of memory"), strings.Contains(low, "unable to allocate"):
		return refusal{failed, m.Title + " does not fit in this computer's memory now: close some programs, or choose a smaller model"}
	}
	if said == "" {
		said = "no reason was given"
	}
	return refusal{failed, "Ollama could not answer: " + said}
}
