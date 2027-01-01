package helper

import (
	_ "embed"
	"encoding/json"
	"errors"
	"html"
	"strings"
	"time"
)

// What the window shows and asks. The page in it says what the user did, as JSON, and is given the state back. It is
// reached only from inside the app (the window's own messages, or on Linux the terminal it runs in): never by the port.

type jobState struct {
	Name  string          `json:"name"`
	Title string          `json:"title"`
	On    bool            `json:"on"`
	Ticks []Tick          `json:"ticks"`
	Set   map[string]bool `json:"set"`
	State any             `json:"state"`
}

type siteState struct {
	ID        string   `json:"id"`
	Origin    string   `json:"origin"`
	Browser   string   `json:"browser"`
	Jobs      []string `json:"jobs"`
	Added     int64    `json:"added"`
	Connected bool     `json:"connected"`
}

type questionState struct {
	ID      string   `json:"id"`
	Origin  string   `json:"origin"`
	Browser string   `json:"browser"`
	Number  string   `json:"number"`
	Asks    []string `json:"asks"`
	Jobs    []string `json:"jobs"`
	Ready   bool     `json:"ready"`
}

type state struct {
	Version  string          `json:"version"`
	Port     int             `json:"port"`
	Paused   bool            `json:"paused"`
	Problems []string        `json:"problems"`
	Login    map[string]bool `json:"login"`
	Jobs     []jobState      `json:"jobs"`
	Sites    []siteState     `json:"sites"`
	Question *questionState  `json:"question"`
	Shut     bool            `json:"shut"`
	Error    string          `json:"error"`
	Usage    *Usage          `json:"usage"` // (only when the page asks: a model is at work, and its page is shown)
}

func (a *App) state() state {
	can, is := a.system.LoginStart()
	a.mu.Lock()
	s := state{Version: a.Version, Port: a.port, Paused: a.paused, Problems: []string{}, Login: map[string]bool{"can": can, "on": is}, Sites: []siteState{}, Shut: a.asking.shut || len(a.asking.noTo) > 0}
	for _, p := range []string{a.problem, a.keepFail} {
		if p != "" {
			s.Problems = append(s.Problems, p)
		}
	}
	for _, k := range a.kept.Sites {
		one := siteState{ID: k.ID, Origin: k.Origin, Browser: k.Browser, Jobs: k.Jobs, Added: k.Added}
		for l := range a.live {
			one.Connected = one.Connected || l.site == k.ID
		}
		s.Sites = append(s.Sites, one)
	}
	if q := a.asking.now; q != nil {
		s.Question = &questionState{ID: q.id, Origin: q.origin, Browser: q.browser, Number: q.number, Ready: time.Since(q.at) >= settle}
		for _, j := range q.jobs {
			s.Question.Asks = append(s.Question.Asks, a.job(j).Asks())
			s.Question.Jobs = append(s.Question.Jobs, a.job(j).Title())
		}
	}
	for _, j := range a.jobs {
		k := a.kept.job(j.Name())
		set := map[string]bool{}
		for _, t := range j.Ticks() {
			set[t.Name] = k.Ticks[t.Name]
		}
		s.Jobs = append(s.Jobs, jobState{Name: j.Name(), Title: j.Title(), On: k.On, Ticks: j.Ticks(), Set: set})
	}
	a.mu.Unlock()
	for i, j := range a.jobs { // (a job has a lock of its own)
		s.Jobs[i].State = j.State()
	}
	return s
}

// Do is one thing the user did in the window, and the state after it.
func (a *App) Do(message string) string {
	var m struct {
		Do   string `json:"do"`
		Job  string `json:"job"`
		Site string `json:"site"`
		Name string `json:"name"`
		ID   string `json:"id"`
		On   bool   `json:"on"`
		Size int    `json:"size"`
	}
	err := json.Unmarshal([]byte(message), &m)
	var usage *Usage
	if err == nil {
		switch m.Do {
		case "state":
			if m.On {
				usage = a.system.Usage(true)
			}
		case "turn":
			err = a.Turn(m.Job, m.On)
		case "tick":
			err = a.Tick(m.Job, m.Name, m.On)
		case "size":
			err = a.Size(m.Job, m.Name, m.Size)
		case "only":
			err = a.List(m.Job, &m.On, "", "")
		case "list-add":
			err = a.List(m.Job, nil, m.ID, "")
		case "list-remove":
			err = a.List(m.Job, nil, "", m.ID)
		case "press":
			if j := a.job(m.Job); j == nil {
				err = errors.New("there is no such job")
			} else {
				err = j.Press(m.Name, m.ID)
			}
		case "pause":
			a.Pause(m.On)
		case "answer":
			err = a.Answer(m.ID, m.On)
		case "ask":
			a.LetAsk()
		case "allow":
			err = a.Allow(m.Site, m.Job, m.On)
		case "remove":
			err = a.Remove(m.Site)
		case "login":
			err = a.system.SetLoginStart(m.On)
		default:
			err = errors.New("the window asked for something this app does not do")
		}
	}
	s := a.state()
	s.Usage = usage
	if err != nil {
		s.Error = err.Error()
	}
	text, _ := json.Marshal(s)
	return string(text)
}

//go:embed window.html
var windowPage string

//go:embed licences.txt
var licences string

// Page is the window's page. What it sends begins with `secret`, so that no other page that came to be shown there (one
// dropped on the window, say) could say anything as the user.
func Page(secret string) string {
	return strings.NewReplacer("@SECRET@", secret, "@LICENCES@", html.EscapeString(licences)).Replace(windowPage)
}
