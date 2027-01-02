package helper

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"strings"
	"time"

	"ossys-helper/internal/ws"
)

// Pairing: a site asks, on a connection of its own to pairPath; the window shows which site and a number that the site
// shows too; the user says yes there, and nowhere else; the site is given a token of its own. The words are JSON.
//
// A pairing is for the app as a whole (ADR 0211): the site may use what the user has turned on, as the jobs' switches are from one
// moment to the next, and is told which those are when it asks ("services"). The Sites tab can take one away from a site.
//
// A page may ask as often as it likes, and must gain nothing by it. So one question at a time stands, never replaced by
// another; its buttons do nothing for its first second and a half; a site told No is not heard again for ten minutes;
// and after three questions in a row that were not answered with a yes, none is heard until the user says so in the
// window ("Let a site ask").

const (
	pairPath   = "/ossys-helper"
	askFor     = 2 * time.Minute
	settle     = 1500 * time.Millisecond
	noFor      = 10 * time.Minute
	noesHeard  = 3
	pairSpeaks = 1 // the version of these words
)

type asking struct {
	now  *question
	shut bool
	noes int
	noTo map[string]time.Time
}

type question struct {
	id, origin, browser, number string
	site                        string // the one that asks for more, if it has shown that it is known here; else a new one
	at                          time.Time
	answer                      chan *granted // nil: no
}

type granted struct{ id, token string } // (no token: the one the site has goes on)

// pairingOrigin: an origin that may ask at all: a secure one, or a page of this computer's own (a developer's).
func pairingOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil || len(origin) > 300 || strings.ToLower(origin) != origin {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && loopbackName(u.Hostname()))
}

// browserOf is what a browser says it is, for the list. A label only: nothing is decided by it.
func browserOf(agent string) string {
	for _, b := range [][2]string{{"Edg/", "Edge"}, {"OPR/", "Opera"}, {"Firefox/", "Firefox"}, {"Chrome/", "Chrome"}, {"Safari/", "Safari"}} {
		if strings.Contains(agent, b[0]) {
			return b[1]
		}
	}
	return "a browser"
}

func random(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

type told struct {
	Type      string             `json:"type"`
	Name      string             `json:"name,omitempty"`
	Version   string             `json:"version,omitempty"`
	Protocols []int              `json:"protocols,omitempty"`
	Jobs      map[string]jobTold `json:"jobs,omitempty"`
	Number    string             `json:"number,omitempty"`
	Seconds   int                `json:"seconds,omitempty"`
	ID        string             `json:"id,omitempty"`
	Token     string             `json:"token,omitempty"`
	Nonce     string             `json:"nonce,omitempty"`
	Code      string             `json:"code,omitempty"`
	Message   string             `json:"message,omitempty"`
	Services  []service          `json:"services,omitempty"`
}

// service is a job as a site is told of it: whether it may use it now.
type service struct {
	Name  string `json:"name"`
	Title string `json:"title"`
	On    bool   `json:"on"`
}

type jobTold struct {
	Path      string `json:"path"`
	Protocols []int  `json:"protocols"`
}

// pairing is one connection to pairPath: hello each way, then one thing asked.
func (a *App) pairing(c *ws.Conn, origin, agent string) {
	defer c.Close(1000, "")
	say := func(t told) bool {
		text, _ := json.Marshal(t)
		return c.Send(ws.Text, text) == nil
	}
	refuse := func(code, why string) { say(told{Type: "refused", Code: code, Message: why}) }
	var ask struct {
		Type      string `json:"type"`
		Protocols []int  `json:"protocols"`
		ID        string `json:"id"`
		Proof     string `json:"proof"`
	}
	hear := func(want string) bool {
		m, text, err := c.Read(time.Now().Add(helloWait))
		return err == nil && text && json.Unmarshal(m, &ask) == nil && (want == "" || ask.Type == want)
	}
	if !hear("hello") {
		return
	}
	jobs := map[string]jobTold{}
	for _, j := range a.jobs {
		jobs[j.Name()] = jobTold{j.Path(), j.Protocols()}
	}
	// (Told whatever the other speaks: each side can then say which of the two is the older.)
	nonce := base64.StdEncoding.EncodeToString(random(32))
	if !say(told{Type: "hello", Name: Name, Version: a.Version, Protocols: []int{pairSpeaks}, Jobs: jobs, Nonce: nonce}) {
		return
	}
	common, newer := false, false
	for _, p := range ask.Protocols {
		common, newer = common || p == pairSpeaks, newer || p > pairSpeaks
	}
	if !common {
		why := "this OSSys is older than " + Name + " " + a.Version + " can speak with: reload OSSys to update it"
		if newer {
			why = Name + " " + a.Version + " is older than this OSSys needs: get the newer one"
		}
		refuse("version", why)
		return
	}
	if !hear("") {
		return
	}
	// A site known here says so by its id and a proof made with its token and this connection's nonce: the token itself is not sent,
	// as another program may have taken this app's port.
	mine := false
	if ask.ID != "" {
		a.mu.Lock()
		s := a.kept.site(ask.ID)
		mine = s != nil && s.Origin == origin && same(ask.Proof, siteProof(s.Hash, nonce))
		a.mu.Unlock()
	}
	switch ask.Type {
	case "forget":
		if mine {
			a.Remove(ask.ID)
		}
		say(told{Type: "forgotten"})
	case "services":
		if !mine {
			refuse("unknown", Name+" does not know this browser: pair again")
			return
		}
		say(told{Type: "services", Services: a.services(ask.ID)})
	case "pair":
		site := ""
		if mine {
			site = ask.ID
		}
		q, code, why := a.ask(origin, browserOf(agent), site)
		if q == nil {
			refuse(code, why)
			return
		}
		if !say(told{Type: "number", Number: q.number, Seconds: int(askFor.Seconds())}) {
			a.withdraw(q)
			return
		}
		a.system.Asked()
		gone := make(chan struct{})
		go func() { // (nothing more is to come from the site; what ends here is the site giving up)
			c.Read(time.Now().Add(askFor + time.Minute))
			close(gone)
		}()
		select {
		case g := <-q.answer:
			if g == nil {
				refuse("no", "the answer in "+Name+" was No")
			} else {
				say(told{Type: "paired", ID: g.id, Token: g.token})
			}
		case <-time.After(askFor):
			a.withdraw(q)
			refuse("late", "there was no answer in "+Name+" within two minutes")
		case <-gone:
			a.withdraw(q)
		}
	}
}

// siteProof is a site's word that it has the token whose hash is kept.
func siteProof(hash, nonce string) string {
	key, _ := base64.StdEncoding.DecodeString(hash)
	m := hmac.New(sha256.New, key)
	m.Write([]byte("OSSys Helper site 1\x00" + nonce))
	return base64.StdEncoding.EncodeToString(m.Sum(nil))
}

// services are the jobs, and which of them a site may use now.
func (a *App) services(id string) []service {
	a.mu.Lock()
	defer a.mu.Unlock()
	list, s := []service{}, a.kept.site(id)
	for _, j := range a.jobs {
		list = append(list, service{j.Name(), j.Title(), s != nil && s.may(j.Name()) && a.running[j.Name()]})
	}
	return list
}

// ask puts a question up, if one may be.
func (a *App) ask(origin, browser, site string) (*question, string, string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case a.asking.now != nil:
		return nil, "busy", Name + " is already asking about a site: answer that first"
	case a.asking.shut:
		return nil, "shut", Name + " is not letting sites ask: open it, and under Sites press Let a site ask"
	case time.Now().Before(a.asking.noTo[origin]):
		return nil, "no", "the answer in " + Name + " was No a short while ago: open it, and under Sites press Let a site ask"
	}
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return nil, "failed", err.Error()
	}
	q := &question{id: hex.EncodeToString(random(8)), origin: origin, browser: browser, site: site, at: time.Now(),
		number: fmt.Sprintf("%03d %03d", n.Int64()/1000, n.Int64()%1000), answer: make(chan *granted, 1)}
	a.asking.now = q
	return q, "", ""
}

// unasked counts a question that got no yes. Called with the lock.
func (a *App) unasked() {
	a.asking.now = nil
	if a.asking.noes++; a.asking.noes >= noesHeard {
		a.asking.shut = true
	}
}

func (a *App) withdraw(q *question) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.asking.now == q {
		a.unasked()
	}
}

// Answer is the user's, from the window alone.
func (a *App) Answer(id string, yes bool) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	q := a.asking.now
	if q == nil || q.id != id {
		return errors.New("that question is no longer there")
	}
	if time.Since(q.at) < settle {
		return errors.New("too soon: read the question first")
	}
	if !yes {
		a.unasked()
		if a.asking.noTo == nil || len(a.asking.noTo) > 1000 {
			a.asking.noTo = map[string]time.Time{}
		}
		a.asking.noTo[q.origin] = time.Now().Add(noFor)
		q.answer <- nil
		return nil
	}
	g := &granted{id: q.site}
	if s := a.kept.site(q.site); s != nil {
		s.Denied = nil
	} else {
		g = &granted{id: hex.EncodeToString(random(8)), token: base64.RawURLEncoding.EncodeToString(random(32))}
		a.kept.Sites = append(a.kept.Sites, site{ID: g.id, Origin: q.origin, Browser: q.browser, Hash: TokenHash(g.token), Added: now()})
	}
	a.asking.now, a.asking.noes = nil, 0
	err := a.keep()
	q.answer <- g
	return err
}

// LetAsk hears sites' questions again.
func (a *App) LetAsk() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.asking.shut, a.asking.noes, a.asking.noTo = false, 0, nil
}
