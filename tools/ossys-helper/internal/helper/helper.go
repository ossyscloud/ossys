// Package helper is the app itself, whatever jobs it has and whatever system it runs on: its settings, the sites that
// may use it, the one port they connect to, and what its window shows and asks. A job is a part behind the interface
// Job; what is particular to an operating system is behind System. ADR 0199 has the reasons.
package helper

import (
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"ossys-helper/internal/ws"
)

// Name is what the app calls itself.
const Name = "OSSys Helper"

// DefaultPort is where OSSys looks for the app, on 127.0.0.1 alone. (ossys-netd's is 7677: both may run.)
const DefaultPort = 7678

// Job is one thing the app does for OSSys. It takes its connections only from the app, which has made sure of the
// site, its token, that the site may use this job and that the job is on.
type Job interface {
	Name() string               // in the settings, and in a pairing's list
	Title() string              // its tab
	Asks() string               // what a yes lets a site do: "... may <this>"
	Path() string               // where its connections come, the version of its protocol last
	Protocols() []int           // the versions of its protocol it speaks
	Ticks() []Tick              // its own choices, each off as shipped
	SetTick(string, bool)       // one of them, as kept or as the user changed it
	Press(string, string) error // a button of its own in its tab, and what it is about; its work is done in the background
	Start()                     // turned on
	Stop()                      // turned off, or the app is ending; its connections have ended
	Serve(connection *ws.Conn)  // one connection, until it ends
	State() any                 // what its tab shows
}

// Lister is a job with a list of what it may do, which the user edits.
type Lister interface {
	SetList(only bool, entries []string)    // as kept or as the user changed it
	ReadEntry(typed string) (string, error) // an entry as it is kept, or why it is none
}

// Sizer is a job with things whose size the user chooses.
type Sizer interface {
	SetSize(name string, size int) error // as kept or as the user changed it; an error: there is no such thing, or size
}

// Tick is a choice of a job's, for its tab.
type Tick struct {
	Name  string `json:"name"`
	Label string `json:"label"`
	Note  string `json:"note"`
}

// System is what the app needs of the operating system.
type System interface {
	Folder() (string, error)  // where the settings go: the user's own folder
	Store() (string, error)   // where large things go: the user's own, and never one that is copied to other computers
	LoginStart() (bool, bool) // whether the app can be started when the user signs in to the computer, and whether it is
	SetLoginStart(bool) error
	Asked()                  // a site asks to pair: the window is to be seen, without taking what the user is typing
	Usage(cards bool) *Usage // how busy the computer is now, with its graphics cards or without
}

// The operations every job's protocol begins with, and its error (PROTOCOL.md, "Frames" and "Proof").
const (
	OpHello, OpChallenge = 0x01, 0x0c
	OpProof, OpError     = 0x8c, 0x8f
	codeDenied           = 7
	codeInvalid          = 8
	codeAuth             = 9
	codeUnsupported      = 10
	codeOff              = 14 // the job is off, or the app paused
)

// ErrorPayload is an ERROR's payload.
func ErrorPayload(code int, why string) []byte {
	if len(why) > 200 {
		why = why[:200]
	}
	return append(binary.LittleEndian.AppendUint16(nil, uint16(code)), strings.ToValidUTF8(why, "")...)
}

// App is the whole.
type App struct {
	Version string
	jobs    []Job
	system  System
	port    int

	mu       sync.Mutex
	kept     settings
	running  map[string]bool
	paused   bool
	problem  string // why the port cannot be listened on, or the settings not kept
	live     map[*live]bool
	asking   asking
	waiting  int
	most     int
	keepAt   string
	keepFail string
}

// live is a connection of a job's.
type live struct {
	site string
	job  string
	c    *ws.Conn
}

// New reads the settings and turns on the jobs that were on.
func New(version string, port, most int, system System, jobs ...Job) (*App, error) {
	a := &App{Version: version, jobs: jobs, system: system, port: port, most: most, running: map[string]bool{}, live: map[*live]bool{}}
	if err := a.load(); err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, j := range jobs {
		for _, t := range j.Ticks() {
			j.SetTick(t.Name, a.kept.job(j.Name()).Ticks[t.Name])
		}
		if l, ok := j.(Lister); ok {
			l.SetList(a.kept.job(j.Name()).Only, a.kept.job(j.Name()).List)
		}
		if z, ok := j.(Sizer); ok {
			for name, size := range a.kept.job(j.Name()).Sizes {
				z.SetSize(name, size) // (one that is not offered any more is passed over)
			}
		}
		a.set(j)
	}
	return a, nil
}

func (a *App) job(name string) Job {
	for _, j := range a.jobs {
		if j.Name() == name {
			return j
		}
	}
	return nil
}

// set starts or stops a job as its switch and Pause say. Called with the lock; connections are ended by cut before.
func (a *App) set(j Job) {
	want := a.kept.job(j.Name()).On && !a.paused
	if want == a.running[j.Name()] {
		return
	}
	a.running[j.Name()] = want
	if want {
		j.Start()
	} else {
		j.Stop()
	}
}

// cut ends the connections `which` picks, saying why. Called with the lock.
func (a *App) cut(code int, why string, which func(*live) bool) {
	for l := range a.live {
		if which(l) {
			delete(a.live, l)
			go func() {
				l.c.Send(ws.Binary, append([]byte{OpError, 0, 0, 0, 0}, ErrorPayload(code, why)...))
				l.c.Close(1008, why)
			}()
		}
	}
}

// Turn turns a job on or off, and keeps it so.
func (a *App) Turn(name string, on bool) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	j := a.job(name)
	if j == nil {
		return errors.New("there is no such job")
	}
	k := a.kept.job(name)
	k.On = on
	a.kept.Jobs[name] = k
	if !on {
		a.cut(codeOff, j.Title()+" was turned off in "+Name, func(l *live) bool { return l.job == name })
	}
	a.set(j)
	return a.keep()
}

// Tick sets a job's own choice, and keeps it.
func (a *App) Tick(name, tick string, on bool) error {
	a.mu.Lock()
	j := a.job(name)
	known := false
	if j != nil {
		for _, t := range j.Ticks() {
			known = known || t.Name == tick
		}
	}
	if !known {
		a.mu.Unlock()
		return errors.New("there is no such choice")
	}
	k := a.kept.job(name)
	k.Ticks[tick] = on
	a.kept.Jobs[name] = k
	err := a.keep()
	a.mu.Unlock()
	j.SetTick(tick, on)
	return err
}

// Size sets the size of one of a job's things, and keeps it.
func (a *App) Size(name, what string, size int) error {
	z, ok := a.job(name).(Sizer)
	if !ok {
		return errors.New("there is no such choice")
	}
	if err := z.SetSize(what, size); err != nil {
		return err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	k := a.kept.job(name)
	if k.Sizes == nil {
		k.Sizes = map[string]int{}
	}
	k.Sizes[what] = size
	a.kept.Jobs[name] = k
	return a.keep()
}

const listMost = 1000

// List changes a job's list: whether nothing else is allowed (`only`, nil: as it is), what is added to it (one entry, or several with spaces,
// commas or new lines between), and what is taken away. Nothing is added unless all of it can be.
func (a *App) List(name string, only *bool, add, remove string) error {
	l, ok := a.job(name).(Lister)
	if !ok {
		return errors.New("there is no such list")
	}
	a.mu.Lock()
	k, err := a.listed(l, name, only, add, remove)
	a.mu.Unlock()
	if k != nil { // (outside the lock: it speaks to pages)
		l.SetList(k.Only, k.List)
	}
	return err
}

func (a *App) listed(l Lister, name string, only *bool, add, remove string) (*jobKept, error) {
	k := a.kept.job(name)
	if only != nil {
		k.Only = *only
	}
	list := slices.DeleteFunc(slices.Clone(k.List), func(e string) bool { return e == remove })
	for _, typed := range strings.FieldsFunc(add, func(r rune) bool { return unicode.IsSpace(r) || r == ',' || r == ';' }) {
		e, err := l.ReadEntry(typed)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(list, e) {
			list = append(list, e)
		}
	}
	if len(list) > listMost {
		return nil, errors.New("the list is full")
	}
	k.List = list
	a.kept.Jobs[name] = k
	return &k, a.keep()
}

// Pause stops every job until it is lifted, or the app is started again.
func (a *App) Pause(on bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.paused = on
	if on {
		a.cut(codeOff, Name+" was paused", func(*live) bool { return true })
	}
	for _, j := range a.jobs {
		a.set(j)
	}
}

// Paused says whether it is.
func (a *App) Paused() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.paused
}

// Remove forgets a site, whose connections end.
func (a *App) Remove(id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	for i, s := range a.kept.Sites {
		if s.ID == id {
			a.kept.Sites = append(a.kept.Sites[:i:i], a.kept.Sites[i+1:]...)
			a.cut(codeDenied, "this site was removed in "+Name, func(l *live) bool { return l.site == id })
			return a.keep()
		}
	}
	return errors.New("there is no such site")
}

// Allow lets a site use a job, or no longer.
func (a *App) Allow(id, job string, on bool) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.kept.site(id)
	if s == nil || a.job(job) == nil {
		return errors.New("there is no such site")
	}
	jobs := []string{}
	for _, j := range s.Jobs {
		if j != job {
			jobs = append(jobs, j)
		}
	}
	if on {
		jobs = append(jobs, job)
	} else {
		a.cut(codeDenied, "this site may no longer use "+a.job(job).Title(), func(l *live) bool { return l.site == id && l.job == job })
	}
	s.Jobs = jobs
	return a.keep()
}

// End stops everything.
func (a *App) End() {
	a.mu.Lock()
	defer a.mu.Unlock()
	for l := range a.live {
		l.c.Close(1001, Name+" was closed")
	}
	a.kept.Jobs = map[string]jobKept{}
	for _, j := range a.jobs {
		a.set(j)
	}
}

func (a *App) trouble(format string, more ...any) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.problem = fmt.Sprintf(format, more...)
}

func now() int64 { return time.Now().Unix() }
