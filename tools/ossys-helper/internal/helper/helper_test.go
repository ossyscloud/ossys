package helper

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ossys-helper/internal/ws"
)

type nowhere struct{ dir string }

func (n nowhere) Folder() (string, error) { return n.dir, nil }
func (n nowhere) Store() (string, error)  { return n.dir, nil }
func (nowhere) Usage(bool) *Usage         { return &Usage{} }
func (nowhere) LoginStart() (bool, bool)  { return false, false }
func (nowhere) SetLoginStart(bool) error  { return nil }
func (nowhere) Asked()                    {}

type idle struct{ name string }

func (i idle) Name() string             { return i.name }
func (i idle) Title() string            { return i.name }
func (idle) Asks() string               { return "do nothing" }
func (i idle) Path() string             { return "/" + i.name + "/1" }
func (idle) Protocols() []int           { return []int{1} }
func (idle) Ticks() []Tick              { return nil }
func (idle) SetTick(string, bool)       {}
func (idle) Press(string, string) error { return nil }
func (idle) Start()                     {}
func (idle) Stop()                      {}
func (idle) Serve(*ws.Conn)             {}
func (idle) State() any                 { return nil }

func TestPairing(t *testing.T) {
	dir := t.TempDir()
	app := func() *App {
		a, err := New("test", 0, 32, nowhere{dir}, idle{"one"}, idle{"two"})
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	a := app()
	const site = "https://a.example"
	for _, o := range []string{"null", "http://a.example", "https://a.example/", "https://A.example", "file://", "https://u@a.example"} {
		if pairingOrigin(o) {
			t.Errorf("%s may ask", o)
		}
	}
	q, _, _ := a.ask(site, "Edge", "")
	if other, code, _ := a.ask("https://b.example", "Edge", ""); other != nil || code != "busy" {
		t.Error("a second question was put up over the first")
	}
	if a.Answer(q.id, true) == nil {
		t.Error("a yes was taken at once")
	}
	q.at = q.at.Add(-settle)
	if err := a.Answer(q.id, true); err != nil {
		t.Fatal(err)
	}
	g := <-q.answer
	s := a.kept.site(g.id)
	// A yes is for the app as a whole, turns nothing on, and the site is told what is on as it changes.
	told := func(want string) {
		t.Helper()
		if text, _ := json.Marshal(a.services(g.id)); string(text) != want {
			t.Errorf("the services: %s", text)
		}
	}
	told(`[{"name":"one","title":"one","on":false},{"name":"two","title":"two","on":false}]`)
	a.Turn("one", true)
	a.Turn("two", true)
	a.Allow(g.id, "two", false)
	told(`[{"name":"one","title":"one","on":true},{"name":"two","title":"two","on":false}]`)
	if !s.may("one") || s.may("two") {
		t.Error("a job taken from a site")
	}
	a.Turn("two", false)
	path := filepath.Join(dir, "settings.json")
	kept, _ := os.ReadFile(path)
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 || strings.Contains(string(kept), g.token) {
		t.Error("the settings: mode, or a token in them")
	}
	// Known already: the same site and token, with all of it again. One that shows no proof is a new site.
	if q, _, _ = a.ask(site, "Edge", g.id); q == nil {
		t.Fatal("not asked")
	}
	q.at = q.at.Add(-settle)
	a.Answer(q.id, true)
	if g2 := <-q.answer; g2.id != g.id || g2.token != "" || len(a.kept.Sites) != 1 || !a.kept.site(g.id).may("two") || a.running["two"] {
		t.Error("pairing again")
	}
	if siteProof(TokenHash(g.token), "a") == siteProof(TokenHash(g.token), "b") || siteProof(TokenHash(g.token), "a") == siteProof(TokenHash("x"), "a") {
		t.Error("the proof")
	}
	// No is not asked again; and unanswered questions shut the asking for everyone.
	q, _, _ = a.ask(site, "Edge", "")
	q.at = q.at.Add(-settle)
	a.Answer(q.id, false)
	if q, code, _ := a.ask(site, "Edge", ""); q != nil || code != "no" {
		t.Error("asked again after No")
	}
	for range 2 {
		q, _, _ := a.ask("https://c.example", "Edge", "")
		a.withdraw(q)
	}
	if q, code, _ := a.ask("https://d.example", "Edge", ""); q != nil || code != "shut" {
		t.Error("a flood is still heard")
	}
	a.LetAsk()
	if q, _, _ := a.ask(site, "Edge", ""); q == nil {
		t.Error("not heard after the user said so")
	}
	// Kept: another start knows the site. A file that cannot be read pairs nobody.
	if b := app(); b.kept.site(g.id) == nil || !b.running["one"] {
		t.Error("not kept")
	}
	// (A site of before 0.2.10, which had been given one job.)
	os.WriteFile(path, []byte(`{"version":1,"sites":[{"id":"x","jobs":["one"]}]}`), 0o600)
	if s := app().kept.site("x"); !s.may("one") || s.may("two") {
		t.Error("an older file")
	}
	os.WriteFile(path, []byte("{"), 0o600)
	b := app()
	if len(b.kept.Sites) != 0 || b.running["one"] || b.keepFail == "" {
		t.Error("an unreadable file")
	}
	var st state
	json.Unmarshal([]byte(b.Do(`{"do":"nothing known"}`)), &st)
	if st.Error == "" {
		t.Error("an unknown command")
	}
}
