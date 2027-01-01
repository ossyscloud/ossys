// Package usage is the job Usage: it tells a page, once a second, how busy this computer is (USAGE.md, ADR 0204).
// Nothing is measured while no page is connected, and the graphics cards only while a page asks for them.
package usage

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/ws"
)

// The job's protocol, version 1. Frames as the relay's, all of them of number 0.
const (
	opAsk, opWelcome, opSample = 0x10, 0x81, 0x90

	every   = time.Second
	askMost = 1024 // bytes
)

// Job is the job Usage.
type Job struct {
	version string
	measure func(cards bool) *helper.Usage

	mu       sync.Mutex
	stop     chan struct{} // closed when the job is turned off; nil while it is off
	watching map[*ws.Conn]bool
}

// New makes the job. `measure` says how busy the computer is now.
func New(version string, measure func(cards bool) *helper.Usage) *Job {
	return &Job{version: version, measure: measure, watching: map[*ws.Conn]bool{}}
}

func (*Job) Name() string  { return "usage" }
func (*Job) Title() string { return "Usage" }
func (*Job) Asks() string {
	return "read how busy this computer is: its processor, its memory and its graphics card"
}
func (*Job) Path() string               { return "/ossys-usage/1" }
func (*Job) Protocols() []int           { return []int{1} }
func (*Job) Ticks() []helper.Tick       { return nil }
func (*Job) SetTick(string, bool)       {}
func (*Job) Press(string, string) error { return errors.New("there is no such button") }

// Start is the job turned on.
func (j *Job) Start() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.stop = make(chan struct{})
}

// Stop is the job turned off.
func (j *Job) Stop() {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.stop != nil {
		close(j.stop)
		j.stop = nil
	}
}

// State is what the tab shows: how many pages are being told, and whether of the graphics cards too.
func (j *Job) State() any {
	j.mu.Lock()
	defer j.mu.Unlock()
	cards := false
	for _, c := range j.watching {
		cards = cards || c
	}
	return map[string]any{"watching": len(j.watching), "cards": cards}
}

// Serve is one connection: a sample a second from the page's first ASK until it goes.
func (j *Job) Serve(c *ws.Conn) {
	j.mu.Lock()
	stop := j.stop
	j.mu.Unlock()
	if stop == nil {
		return
	}
	say := func(op byte, what any) bool {
		text, _ := json.Marshal(what)
		return c.Send(ws.Binary, []byte{op, 0, 0, 0, 0}, text) == nil
	}
	if !say(opWelcome, map[string]any{"version": 1, "name": helper.Name + " " + j.version}) {
		return
	}
	asks, done := make(chan bool), make(chan struct{})
	over := make(chan struct{})
	defer func() {
		close(over)
		j.mu.Lock()
		delete(j.watching, c)
		j.mu.Unlock()
	}()
	go func() {
		defer close(done)
		for {
			cards, err := read(c)
			if err != nil {
				return
			}
			select {
			case asks <- cards:
			case <-over:
				return
			}
		}
	}()
	var tick <-chan time.Time
	cards := false
	for {
		select {
		case <-stop: // (the app is telling the page why, and then ends the connection)
			select {
			case <-done:
			case <-time.After(every):
			}
			return
		case <-done:
			return
		case cards = <-asks:
			j.mu.Lock()
			j.watching[c] = cards
			j.mu.Unlock()
			if tick == nil {
				t := time.NewTicker(every)
				defer t.Stop()
				tick = t.C
				j.measure(false) // (the processor's use is the difference between two looks)
			}
		case <-tick:
			if u := j.measure(cards); u.CPU >= 0 && !say(opSample, u) {
				return
			}
		}
	}
}

// read gives the page's next ASK: whether the graphics cards are wanted.
func read(c *ws.Conn) (bool, error) {
	m, text, err := c.Read(time.Time{})
	if err != nil {
		return false, err
	}
	var ask struct {
		Cards bool `json:"cards"`
	}
	if text || len(m) < 5 || len(m) > askMost || m[0] != opAsk || binary.LittleEndian.Uint32(m[1:]) != 0 || json.Unmarshal(m[5:], &ask) != nil {
		const why = "not a question this job knows"
		c.Send(ws.Binary, []byte{helper.OpError, 0, 0, 0, 0}, helper.ErrorPayload(8, why))
		c.Close(1002, why)
		return false, errors.New(why)
	}
	return ask.Cards, nil
}
