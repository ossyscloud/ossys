// Package models is the job Models: language models on this computer, for OSSys. The work is Ollama's, a copy of it that this app
// fetches at the user's word, runs for itself alone and ends with itself. OSSys is given three things: which models are here, which
// is loaded, and answers to questions (session.go has the words). It cannot fetch, delete or change anything, and nothing of what
// is asked or answered is shown here, kept or logged.
package models

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/ws"
)

// Job is the job, whether on or off.
type Job struct {
	Cards   func() []helper.Card // asks for this computer's graphics cards: NVIDIA's alone can be seen
	version string
	store   string
	engine  engine
	turn    chan struct{} // held by the question being answered: one at a time
	down    atomic.Uint64 // from OSSys
	up      atomic.Uint64 // to it

	mu      sync.Mutex
	on      bool
	started time.Time
	life    context.Context // ends as the job is turned off
	end     context.CancelFunc
	task    *task
	problem string
	asks    int // questions being answered, waiting, or on their way
	asked   int
	last    *rate
	looked  time.Time
	loaded  *loaded
	doing   *doings
	card    int64 // the memory of the largest card; -1: none was found, 0: not looked yet
	sought  time.Time
}

type doings struct {
	Model string `json:"model"`
	What  string `json:"what"` // starting, loading, reading (the question), thinking, answering
}

// task is the one thing being fetched, unpacked or deleted.
type task struct {
	What  string `json:"what"` // "ollama", or a model's name
	Doing string `json:"doing"`
	Done  int64  `json:"done"`
	Of    int64  `json:"of"`
	stop  context.CancelFunc
}

// rate is how fast the last answer was, in tokens a second.
type rate struct {
	Model string  `json:"model"`
	Read  float64 `json:"read"`
	Wrote float64 `json:"wrote"`
}

// New makes the job, off. `store` is the folder it keeps Ollama and the models in.
func New(version, store string) *Job {
	return &Job{version: version, store: store, turn: make(chan struct{}, 1)}
}

func (j *Job) Name() string     { return "models" }
func (j *Job) Title() string    { return "Models" }
func (j *Job) Path() string     { return "/ossys-models/1" }
func (j *Job) Protocols() []int { return []int{1} }
func (j *Job) Asks() string {
	return "ask questions of the language models you get in this app"
}
func (j *Job) Ticks() []helper.Tick { return nil }
func (j *Job) SetTick(string, bool) {}

// sizes are the contexts offered, in tokens. Every model here was made for the largest or more; what it costs is memory, mostly the card's.
var sizes = []int{16384, 32768, 65536, 131072}

// option is something of a model that OSSys may set for a question, and its user there: what it is, what it may be, and what it is when
// the question does not say.
type option struct {
	Name   string  `json:"name"`
	Title  string  `json:"title"`
	About  string  `json:"about"`
	Values []value `json:"values"`
	Value  string  `json:"value"`
}

type value struct {
	Value string `json:"value"`
	Title string `json:"title"`
}

// options are those of a model.
func (m *model) options() []option {
	o := option{Name: "context", Title: "How much it can hold", About: "The conversation, files and its thinking, in tokens: about three quarters as many words. More takes more memory, and may be slower. The model is loaded again when this changes.", Value: strconv.Itoa(m.Context)}
	for _, n := range sizes {
		o.Values = append(o.Values, value{strconv.Itoa(n), fmt.Sprintf("%d,%03d", n/1000, n%1000)})
	}
	list := []option{o}
	if m.levels != nil {
		list = append(list, option{"thinking", "How long it thinks", "Before it answers, and between the things it does. Longer takes more time, and may be more often right.", m.levels, m.think.(string)})
	}
	return list
}

func (j *Job) Start() {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.on {
		return
	}
	j.on, j.started, j.problem, j.asked, j.last = true, time.Now(), "", 0, nil
	j.life, j.end = context.WithCancel(context.Background())
	j.down.Store(0)
	j.up.Store(0)
}

// Stop: Ollama ends, and a fetch stops (what has come of it stays, to go on from).
func (j *Job) Stop() {
	j.mu.Lock()
	if j.on {
		j.on = false
		j.end()
	}
	j.loaded = nil
	j.mu.Unlock()
	j.engine.down()
}

// Uses says whether a port of this computer is one that Ollama listens on for this app: OSSys's programs never reach it.
func (j *Job) Uses(port int) bool {
	a, b := j.engine.ports()
	return port != 0 && (port == a || port == b)
}

func (j *Job) Serve(c *ws.Conn) {
	j.mu.Lock()
	on, life := j.on, j.life
	j.mu.Unlock()
	if on {
		newSession(j, c, life).run()
	}
}

// ---- The buttons of its tab

// Press is one of them: the user's own word, from the window alone.
func (j *Job) Press(button, name string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if button == "stop" {
		if j.task != nil {
			j.task.stop()
		}
		return nil
	}
	if !j.on {
		return errors.New("turn Models on first")
	}
	if button == "free" {
		if j.doing == nil { // (Ollama ends, and is started again by the next question)
			go j.engine.down()
		}
		return nil
	}
	if j.task != nil {
		return errors.New("wait until what is being done here has ended, or stop it")
	}
	m := find(name)
	if m == nil && name != "ollama" {
		return errors.New("there is no such model")
	}
	switch button {
	case "get":
		if ours.url == "" {
			return errors.New("Ollama is not offered here for this kind of computer")
		}
		if m == nil {
			j.begin("ollama", j.getOllama)
		} else {
			j.begin(name, func(ctx context.Context, t *task) error { return j.getModel(ctx, t, m) })
		}
	case "delete":
		if m == nil {
			j.begin("ollama", j.deleteOllama)
		} else {
			j.begin(name, func(_ context.Context, t *task) error { return j.deleteModel(t, m) })
		}
	default:
		return errors.New("there is no such button")
	}
	return nil
}

// begin does a task in the background. Called with the lock.
func (j *Job) begin(what string, do func(context.Context, *task) error) {
	ctx, stop := context.WithCancel(j.life)
	t := &task{What: what, stop: stop}
	j.task, j.problem = t, ""
	go func() {
		defer stop()
		err := do(ctx, t)
		j.mu.Lock()
		defer j.mu.Unlock()
		j.task = nil
		if err != nil && !errors.Is(err, errStopped) {
			title := "Ollama"
			if m := find(what); m != nil {
				title = m.Title
			}
			j.problem = title + ": " + strings.TrimSuffix(err.Error(), ".") + "."
		}
	}()
}

func (j *Job) at(t *task, doing string, done, of int64) {
	j.mu.Lock()
	t.Doing, t.Done, t.Of = doing, done, of
	j.mu.Unlock()
}

const spare = 1 << 30 // left free on the disc, whatever is fetched

// free is how much of the disc is, where the folder is or will be.
func (j *Job) free() (n int64, err error) {
	at := j.store
	for n, err = room(at); err != nil && filepath.Dir(at) != at; n, err = room(at) {
		at = filepath.Dir(at)
	}
	return n, err
}

func (j *Job) space(need int64) error {
	if err := os.MkdirAll(j.folder("coming"), 0o700); err != nil {
		return err
	}
	free, err := j.free()
	if err == nil && free < need+spare { // (the tab says so before the button is pressed; it may have become so since)
		return fmt.Errorf("it needs %.1f GB of the disc with some to spare, and %.1f GB are free", float64(need+spare)/1e9, float64(free)/1e9)
	}
	return err
}

func size(path string) int64 {
	if info, err := os.Stat(path); err == nil {
		return info.Size()
	}
	return 0
}

func (j *Job) getOllama(ctx context.Context, t *task) error {
	if j.hasOllama() {
		return nil
	}
	pack := filepath.Join(j.folder("coming"), filepath.Base(ours.url))
	if err := j.space(ours.size - size(pack+".part") + ours.unpacked); err != nil {
		return err
	}
	if size(pack) != ours.size { // (one there is whole and checked, from a time the app was closed as it unpacked)
		if err := fetch(ctx, ours.url, pack, ours.size, ours.sha256, func(n int64) { j.at(t, "Fetching", n, ours.size) }); err != nil {
			return err
		}
	}
	coming := j.folder("coming-ollama")
	if err := os.RemoveAll(coming); err != nil {
		return err
	}
	err := unpack(pack, coming, ours.unpacked, func() bool { return ctx.Err() != nil }, func(n int64) { j.at(t, "Unpacking", n, ours.unpacked) })
	if err == nil {
		err = patient(func() error { return os.Rename(coming, j.folder("ollama-"+ours.version)) })
	}
	if err != nil {
		os.RemoveAll(coming)
		return err
	}
	os.Remove(pack)
	for _, old := range j.releases() {
		if old != j.folder("ollama-"+ours.version) {
			os.RemoveAll(old)
		}
	}
	return nil
}

// releases are the copies of Ollama here: this version's, and one an older version of the app fetched.
func (j *Job) releases() []string {
	all, _ := filepath.Glob(filepath.Join(j.store, "ollama-*"))
	return all
}

// patient tries again for a while: on Windows a program just ended, or a scanner of viruses, may still hold a file.
func patient(do func() error) (err error) {
	for wait := 100 * time.Millisecond; wait < 7*time.Second; wait *= 2 {
		if err = do(); err == nil {
			return nil
		}
		time.Sleep(wait)
	}
	return err
}

func (j *Job) deleteOllama(_ context.Context, t *task) error {
	j.at(t, "Deleting", 0, 0)
	<-j.engine.down()
	var errs []error
	pack := filepath.Join(j.folder("coming"), filepath.Base(ours.url))
	for _, p := range append(j.releases(), j.folder("coming-ollama"), j.folder("home"), pack, pack+".part") {
		errs = append(errs, patient(func() error { return os.RemoveAll(p) }))
	}
	os.Remove(j.folder("coming")) // (if nothing is left in it)
	return errors.Join(errs...)
}

func (j *Job) coming(b blob) string { return filepath.Join(j.folder("coming"), b.hash()) }

// lacks is how many bytes of a model have not come.
func (j *Job) lacks(m *model) (n int64) {
	for _, f := range m.files {
		if size(j.blobAt(f)) != f.Size && size(j.coming(f)) != f.Size {
			n += f.Size - size(j.coming(f)+".part")
		}
	}
	return n
}

func (j *Job) getModel(ctx context.Context, t *task, m *model) error {
	if j.has(m) {
		return nil
	}
	if err := j.space(j.lacks(m)); err != nil {
		return err
	}
	done := int64(0)
	for _, f := range m.files {
		if size(j.blobAt(f)) != f.Size && size(j.coming(f)) != f.Size {
			err := fetch(ctx, "https://registry.ollama.ai/v2/library/"+m.family()+"/blobs/"+f.Digest, j.coming(f), f.Size, f.hash(), func(n int64) { j.at(t, "Fetching", done+n, m.Size) })
			if err != nil {
				return err
			}
		}
		done += f.Size
	}
	for _, d := range []string{filepath.Dir(j.blobAt(m.files[0])), filepath.Dir(j.manifestAt(m))} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}
	for _, f := range m.files {
		if size(j.coming(f)) == f.Size {
			if err := patient(func() error { return os.Rename(j.coming(f), j.blobAt(f)) }); err != nil {
				return err
			}
		}
	}
	if err := os.RemoveAll(j.otherAt(m)); err != nil {
		return err
	}
	return os.WriteFile(j.manifestAt(m), m.manifest, 0o600)
}

func (j *Job) deleteModel(t *task, m *model) error {
	j.at(t, "Deleting", 0, 0)
	<-j.engine.down()
	kept := map[string]bool{}
	for i := range offered {
		if o := &offered[i]; o != m && j.has(o) {
			for _, f := range o.files {
				kept[f.Digest] = true
			}
		}
	}
	w := *m
	w.Name += wordsTag
	errs := []error{patient(func() error {
		return errors.Join(os.RemoveAll(j.manifestAt(m)), os.RemoveAll(j.otherAt(m)), os.RemoveAll(j.manifestAt(&w)), os.RemoveAll(j.otherAt(&w)))
	})}
	for _, f := range m.files {
		for _, p := range []string{j.blobAt(f), j.coming(f), j.coming(f) + ".part"} {
			if !kept[f.Digest] {
				errs = append(errs, patient(func() error { return os.RemoveAll(p) }))
			}
		}
	}
	// (With the last of them goes the folder: Ollama's own notes in it, and what another program may have had it make there.)
	for i := range offered {
		for _, f := range offered[i].files {
			if _, err := os.Lstat(j.blobAt(f)); err == nil {
				return errors.Join(errs...)
			}
		}
	}
	return errors.Join(append(errs, patient(func() error { return os.RemoveAll(j.folder("models")) }))...)
}

// ---- What its tab shows

type shown struct {
	*model
	Here  bool   `json:"here"`
	Part  int64  `json:"part"`  // bytes of it that have come, where it is not all here
	Room  int64  `json:"room"`  // of the disc, that the rest takes with some to spare
	Suits string `json:"suits"` // "yes", "no", or "" while the cards are being looked for; and why
	Why   string `json:"why"`
	Tight bool   `json:"tight"` // this computer has less main memory than it needs
}

// tight: a computer sold as having so much says a little less, as some is kept for the graphics or by the system: an eighth is let go.
func (m *model) tight(memory int64) bool {
	return memory > 0 && memory < int64(m.Main)<<30/8*7
}

// suits says whether the model, as shipped, runs well on a computer with so much main memory and such a card (-1: none was found), and why. The
// smallest models do without a card, if slowly.
func (m *model) suits(memory, card int64) (bool, string) {
	fits := card > 0 && card >= int64(m.Card)<<30/8*7
	found := "no NVIDIA card was found, and the app can see no other"
	if card > 0 {
		found = fmt.Sprintf("this one has %.0f GB", float64(card)/(1<<30))
	}
	short := fmt.Sprintf("It needs %d GB of main memory, and this computer has %.0f GB.", m.Main, float64(memory)/(1<<30))
	switch {
	case m.Alone && fits:
		return true, "The graphics card can hold all of it."
	case m.tight(memory):
		return false, short
	case fits:
		return true, "There is enough main memory, and the graphics card is large enough."
	case m.Alone && m.Main <= 8:
		return true, fmt.Sprintf("It runs here, but slowly: a graphics card of %d GB would hold all of it, and %s.", m.Card, found)
	}
	return false, fmt.Sprintf("It needs a graphics card of %d GB, and %s.", m.Card, found)
}

// seek looks for the cards, once, and again each minute where none was found. Called with the lock; never waited for.
func (j *Job) seek() {
	if j.Cards == nil || j.card > 0 || time.Since(j.sought) < time.Minute {
		return
	}
	j.sought = time.Now()
	go func() {
		most := int64(-1)
		for _, c := range j.Cards() {
			most = max(most, int64(c.Memory))
		}
		j.mu.Lock()
		j.card = most
		j.mu.Unlock()
	}()
}

// State is what its tab shows. Of what was asked: how many, and how fast the last went.
func (j *Job) State() any {
	list, memory := []shown{}, memory()
	j.mu.Lock()
	j.seek()
	card := j.card
	j.mu.Unlock()
	for i := range offered {
		m := &offered[i]
		s := shown{model: m, Here: j.has(m), Tight: m.tight(memory)}
		if card != 0 {
			ok, why := m.suits(memory, card)
			if s.Suits, s.Why = "no", why; ok {
				s.Suits = "yes"
			}
		}
		if !s.Here {
			s.Room = j.lacks(m) + spare
		}
		for _, f := range m.files {
			if !s.Here {
				s.Part += max(size(j.blobAt(f)), size(j.coming(f)), size(j.coming(f)+".part"))
			}
		}
		list = append(list, s)
	}
	free, _ := j.free()
	part := size(filepath.Join(j.folder("coming"), filepath.Base(ours.url)) + ".part")
	here, runs := j.hasOllama(), j.engine.at() != ""
	j.mu.Lock()
	defer j.mu.Unlock()
	if runs && j.on && time.Since(j.looked) > 2*time.Second {
		j.looked = time.Now()
		go func() { // (never waited for: the window would stand still)
			l := j.engine.loaded(context.Background())
			j.mu.Lock()
			j.loaded = l
			j.mu.Unlock()
		}()
	}
	if !runs {
		j.loaded = nil
	}
	since := int64(0)
	if j.on {
		since = j.started.Unix()
	}
	var t *task
	if j.task != nil {
		copy := *j.task
		t = &copy
	}
	return map[string]any{
		"since": since, "down": j.down.Load(), "up": j.up.Load(), "folder": j.store, "free": free, "memory": memory, "task": t, "problem": j.problem,
		"ollama": map[string]any{"version": ours.version, "size": ours.size, "unpacked": ours.unpacked, "here": here, "part": part, "room": ours.size - part + ours.unpacked + spare, "offered": ours.url != "", "runs": runs},
		"models": list, "loaded": j.loaded, "asked": j.asked, "doing": j.doing, "last": j.last,
	}
}
