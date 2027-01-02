package models

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// engine is Ollama while it runs: started at the first question, by this app, for this app. It is a copy of its own, with a port,
// models and a home folder of its own, so an Ollama the user has is neither touched nor asked.
type engine struct {
	starting sync.Mutex // held by who starts it, for as long as that takes

	mu     sync.Mutex
	child  *child
	set    string // what it was started with beside what it always is
	port   int
	runner int    // the port of the part of it that holds the model, another program of Ollama's
	loads  int    // how many times that part has said that a model is loaded
	card   string // the graphics card's last error since a question began, in its driver's words: "out of memory"
}

// quiet is the environment it gets: this app's, without what would set Ollama otherwise, and with what shuts it in.
func quiet(have []string, home, models string, more ...string) (out []string) {
	for _, v := range have {
		name, _, _ := strings.Cut(v, "=")
		name = strings.ToUpper(name)
		switch {
		case strings.HasPrefix(name, "OLLAMA_"), strings.HasPrefix(name, "LLAMA_"), strings.HasPrefix(name, "GGML_"), strings.HasSuffix(name, "_PROXY"),
			name == "HOME", name == "USERPROFILE":
		default:
			out = append(out, v)
		}
	}
	return append(append(out, more...),
		"OLLAMA_HOST=127.0.0.1:0", // (a port that is free, which it then says)
		"OLLAMA_MODELS="+models, "HOME="+home, "USERPROFILE="+home,
		"OLLAMA_NO_CLOUD=1",
		// Whatever it would connect to beyond this computer goes to a proxy that is not there: it fetches nothing, asks after no
		// new version, and another program that finds its port cannot have it fetch or send a model.
		"HTTP_PROXY=http://127.0.0.1:0", "HTTPS_PROXY=http://127.0.0.1:0",
		// Nothing said to a model is written down (it is not as shipped; the user's own settings are not to change that).
		"OLLAMA_DEBUG=0", "OLLAMA_DEBUG_LOG_REQUESTS=0", "OLLAMA_NOHISTORY=1",
		"LLAMA_ARG_ENDPOINT_SLOTS=0",                                                                                             // (where the part that holds the model would show what it is answering)
		"OLLAMA_NOPRUNE=1", "OLLAMA_NUM_PARALLEL=1", "OLLAMA_MAX_LOADED_MODELS=1", "OLLAMA_MAX_QUEUE=4", "OLLAMA_KEEP_ALIVE=15m", // (what it has read of a conversation goes with it)
		// Words that were seen before are guessed from the text itself, and checked: a program given again with a change is written about twice
		// as fast, and nothing else slower (measured: ADR 0201). A model's own draft goes on beside it.
		"LLAMA_ARG_SPEC_TYPE=ngram-mod",
		// How long a model may be read from the disc without a sign of getting on (5 minutes, if not said): the largest, from a slow disc.
		"OLLAMA_LOAD_TIMEOUT=30m")
}

var (
	listens = regexp.MustCompile(`Listening on 127\.0\.0\.1:(\d+) `)
	holds   = regexp.MustCompile(`starting llama-server.* --port (\d+)`)
	started = []byte("llama-server started in ")
	// (What failed is said on a line of its own, before the one it ends with, "CUDA error" alone, which is what Ollama gives back.)
	carded = regexp.MustCompile(`CUDA error: ([ -~]{1,160})`)
)

// up starts it if it does not run, or runs set otherwise, and gives the address it answers at.
func (e *engine) up(ctx context.Context, program, home, models string, more ...string) (string, error) {
	e.starting.Lock()
	defer e.starting.Unlock()
	set := strings.Join(more, " ")
	if at := e.at(); at != "" && e.set == set {
		return at, nil
	}
	e.set = set
	<-e.down() // (what it had started, if it ended by itself and anything is left)
	for _, d := range []string{home, models} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return "", err
		}
	}
	cmd := exec.Command(program, "serve")
	cmd.Dir = home
	cmd.Env = quiet(os.Environ(), home, models, more...)
	r, w, err := os.Pipe()
	if err != nil {
		return "", err
	}
	cmd.Stderr = w // (what it prints elsewhere is its list of requests, which goes nowhere)
	c, err := launch(cmd)
	w.Close()
	if err != nil {
		r.Close()
		return "", fmt.Errorf("Ollama could not be started: %w", err)
	}
	found := make(chan int, 1)
	last := new(bytes.Buffer)
	e.mu.Lock()
	e.child = c
	e.mu.Unlock()
	go e.listen(r, c, found, last)
	why := errStopped
	select {
	case port, ok := <-found:
		if ok && ctx.Err() == nil {
			e.mu.Lock()
			if e.child == c {
				e.port = port
			}
			e.mu.Unlock()
			if at := e.at(); at != "" {
				return at, nil
			}
		} else if !ok && ctx.Err() == nil {
			why = fmt.Errorf("Ollama ended as it started. It said: %s", strings.TrimSpace(strings.ToValidUTF8(last.String(), "")))
		}
	case <-time.After(time.Minute):
		why = errors.New("Ollama did not start within a minute")
	case <-ctx.Done():
	}
	e.down()
	return "", why
}

// at is where it answers, "" while it does not.
func (e *engine) at() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.child == nil || e.port == 0 {
		return ""
	}
	select {
	case <-e.child.gone:
		return ""
	default:
		return "http://127.0.0.1:" + strconv.Itoa(e.port)
	}
}

// listen reads what it logs, for two numbers and for when a model is loaded. Up to where it listens (so before any question) its last words are held, to say why it
// did not start; after that nothing is kept but the graphics card's last error.
func (e *engine) listen(r *os.File, c *child, found chan<- int, last *bytes.Buffer) {
	defer r.Close()
	in, up := bufio.NewReaderSize(r, 65536), false
	defer func() {
		if !up {
			close(found)
		}
	}()
	for {
		line, long, err := in.ReadLine()
		if err != nil {
			return
		}
		if m := listens.FindSubmatch(line); m != nil && !up {
			up = true
			port, _ := strconv.Atoi(string(m[1]))
			found <- port
		} else if m := holds.FindSubmatch(line); m != nil {
			port, _ := strconv.Atoi(string(m[1]))
			e.mu.Lock()
			if e.child == c {
				e.runner = port
			}
			e.mu.Unlock()
		} else if m := carded.FindSubmatch(line); m != nil {
			e.mu.Lock()
			if e.child == c {
				e.card = strings.TrimSpace(string(m[1]))
			}
			e.mu.Unlock()
		} else if bytes.Contains(line, started) {
			e.mu.Lock()
			e.loads++
			e.mu.Unlock()
		} else if !up {
			if last.Len() > 600 {
				last.Reset()
			}
			last.Write(append(line[:min(len(line), 600)], ' '))
		}
		for long && err == nil {
			_, long, err = in.ReadLine()
		}
	}
}

// ports are those it listens on.
func (e *engine) ports() (int, int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.port, e.runner
}

// cards is the graphics card's error since it was last asked with `anew`, "" for none.
func (e *engine) cards(anew bool) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	said := e.card
	if anew {
		e.card = ""
	}
	return said
}

func (e *engine) loadings() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.loads
}

// down ends it; what it is answering breaks off. The channel closes once it has gone.
func (e *engine) down() <-chan struct{} {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.child == nil {
		none := make(chan struct{})
		close(none)
		return none
	}
	c := e.child
	e.child, e.port, e.runner = nil, 0, 0
	c.end()
	return c.gone
}

var local = &http.Client{Transport: &http.Transport{Proxy: nil, DisableCompression: true}}

// loaded is the model in its memory, if any.
type loaded struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	OnCard int64  `json:"card"`
	Until  int64  `json:"until"`
	as     string // the name it is loaded by
	Holds  int    `json:"holds"` // the context it is loaded with; 0: not said
}

func (e *engine) loaded(ctx context.Context) *loaded {
	at := e.at()
	if at == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	r, _ := http.NewRequestWithContext(ctx, http.MethodGet, at+"/api/ps", nil)
	a, err := local.Do(r)
	if err != nil {
		return nil
	}
	defer a.Body.Close()
	var said struct {
		Models []struct {
			Name     string    `json:"name"`
			Size     int64     `json:"size"`
			SizeVRAM int64     `json:"size_vram"`
			Expires  time.Time `json:"expires_at"`
			Context  int       `json:"context_length"`
		} `json:"models"`
	}
	if json.NewDecoder(io.LimitReader(a.Body, 1<<20)).Decode(&said) != nil {
		return nil
	}
	for _, m := range said.Models {
		if name := strings.TrimSuffix(m.Name, wordsTag); find(name) != nil {
			return &loaded{name, m.Size, m.SizeVRAM, m.Expires.Unix(), m.Name, m.Context}
		}
	}
	return nil
}

// ---- What is on the disc: <store>/ollama-<version>, <store>/models (laid out as Ollama has it), <store>/home, <store>/coming

func (j *Job) program() string {
	return filepath.Join(j.store, "ollama-"+ours.version, filepath.FromSlash(ours.program))
}
func (j *Job) folder(name string) string { return filepath.Join(j.store, name) }
func (j *Job) blobAt(b blob) string {
	return filepath.Join(j.store, "models", "blobs", "sha256-"+b.hash())
}
func (j *Job) manifestAt(m *model) string {
	name, tag, _ := strings.Cut(m.Name, ":")
	return filepath.Join(j.store, "models", "manifests", "registry.ollama.ai", "library", name, tag)
}

// otherAt is where Ollama itself writes the same list now, and looks first: nothing is to be there.
func (j *Job) otherAt(m *model) string {
	name, tag, _ := strings.Cut(m.Name, ":")
	return filepath.Join(j.store, "models", "manifests-v2", "ollama.com", "library", name, tag)
}

// wordsTag ends the name by which a model is loaded without the part that looks at pictures. That part takes 0.7 to 0.9 GB of the card,
// and Ollama keeps another gigabyte free beside it, so it is loaded only for a question with a picture in it. The files are the same.
const wordsTag = "-words"

// forWords puts the list of files for that in its place, and says by which name the model is asked.
func (j *Job) forWords(m *model) (string, error) {
	w := *m
	w.Name += wordsTag
	if err := os.RemoveAll(j.otherAt(&w)); err != nil {
		return "", err
	}
	if text, err := os.ReadFile(j.manifestAt(&w)); err == nil && bytes.Equal(text, m.words) {
		return w.Name, nil
	}
	return w.Name, os.WriteFile(j.manifestAt(&w), m.words, 0o600)
}

func (j *Job) hasOllama() bool {
	info, err := os.Stat(j.program())
	return err == nil && info.Mode().IsRegular()
}

// has: the model is here, whole. Its list of files is compared with the one pinned each time, so that one put in its place by another
// program (Ollama's port would let it) is not asked; the files bear their hashes as names, and were checked as they came.
func (j *Job) has(m *model) bool {
	text, err := os.ReadFile(j.manifestAt(m))
	if err != nil || !bytes.Equal(text, m.manifest) {
		return false
	}
	if _, err := os.Lstat(j.otherAt(m)); err == nil {
		return false
	}
	for _, f := range m.files {
		if info, err := os.Stat(j.blobAt(f)); err != nil || info.Size() != f.Size {
			return false
		}
	}
	return true
}
