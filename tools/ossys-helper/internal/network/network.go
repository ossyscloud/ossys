// Package network is the job Network: this computer as OSSys's networking relay. It speaks the relay protocol,
// tools/ossys-netd/PROTOCOL.md, as ossys-netd does for a user's own computer: connections out, datagrams, names, pings
// and programs' WebSockets, from this computer's own address. It takes no connection in, reads no file and runs
// nothing: the protocol has no such operation, and there is none here. What it knows of where the user went is in
// memory, for its tab, and goes with it.
package network

import (
	"errors"
	"net/netip"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/ws"
)

const refusedKept = 50

// Job is the job, whether on or off. What it has running is in `on`.
type Job struct {
	never    func(int) bool
	version  string
	home     atomic.Bool
	computer atomic.Bool
	down, up atomic.Uint64

	mu       sync.Mutex
	started  time.Time
	on       bool
	policy   *policy
	sessions map[*session]bool
	refused  []refusal
}

type refusal struct {
	To    string `json:"to"`
	Why   string `json:"why"`
	Times int    `json:"times"`
	At    int64  `json:"at"`
}

type connection struct {
	To    string `json:"to"`
	Kind  string `json:"kind"`
	Down  uint64 `json:"down"`
	Up    uint64 `json:"up"`
	Since int64  `json:"since"`
}

// New makes the job, off. `never` are the ports of this computer that are the app's own business (its own, and its model
// server's): not reached through it, whatever the user ticks.
func New(version string, never func(port int) bool) *Job { return &Job{never: never, version: version} }

func (j *Job) Name() string     { return "network" }
func (j *Job) Title() string    { return "Network" }
func (j *Job) Path() string     { return "/ossys-net/1" }
func (j *Job) Protocols() []int { return []int{1} }
func (j *Job) Asks() string {
	return "connect to the internet from this computer, as if from a program here"
}

const homeTick, computerTick = "home", "computer"

func (j *Job) Ticks() []helper.Tick {
	return []helper.Tick{
		{Name: homeTick, Label: "OSSys may also reach the devices on your home network",
			Note: "Printers, routers and file servers often ask for no password. Every program you run in OSSys can then reach them."},
		{Name: computerTick, Label: "OSSys may also reach this computer itself",
			Note: "Databases, developers' servers and other programs that listen only for this computer often trust whatever connects. Every program you run in OSSys can then reach them."}}
}

// SetTick: what is open to what is unticked ends.
func (j *Job) SetTick(name string, on bool) {
	switch name {
	case homeTick:
		j.home.Store(on)
	case computerTick:
		j.computer.Store(on)
	}
	if on {
		return
	}
	for _, s := range j.all() {
		s.endRefused()
	}
}

// Press: its tab has no buttons.
func (j *Job) Press(string, string) error { return errors.New("there is no such button") }

func (j *Job) Start() {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.on {
		return
	}
	j.on, j.started, j.sessions, j.refused = true, time.Now(), map[*session]bool{}, nil
	j.policy = newPolicy(j.home.Load, j.computer.Load, j.never)
	j.down.Store(0)
	j.up.Store(0)
}

// Stop: the app has ended the connections it handed over (Serve returns); nothing else runs.
func (j *Job) Stop() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.on, j.policy, j.refused = false, nil, nil
}

func (j *Job) Serve(c *ws.Conn) {
	j.mu.Lock()
	if !j.on {
		j.mu.Unlock()
		return
	}
	s := newSession(j, c, j.policy)
	j.sessions[s] = true
	j.mu.Unlock()
	s.run()
	j.mu.Lock()
	delete(j.sessions, s)
	j.mu.Unlock()
}

func (j *Job) all() (out []*session) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for s := range j.sessions {
		out = append(out, s)
	}
	return
}

func (j *Job) refuse(to, why string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	now := time.Now().Unix()
	for i, r := range j.refused {
		if r.To == to && r.Why == why {
			r.Times, r.At = r.Times+1, now
			j.refused = append(append(j.refused[:i:i], j.refused[i+1:]...), r)
			return
		}
	}
	if len(j.refused) >= refusedKept {
		j.refused = j.refused[1:]
	}
	j.refused = append(j.refused, refusal{to, why, 1, now})
}

// State is what its tab shows.
func (j *Job) State() any {
	open := []connection{}
	for _, s := range j.all() {
		open = append(open, s.connections()...)
	}
	sort.Slice(open, func(a, b int) bool {
		return open[a].Since > open[b].Since || (open[a].Since == open[b].Since && open[a].To < open[b].To)
	})
	j.mu.Lock()
	defer j.mu.Unlock()
	refused := []refusal{}
	for i := len(j.refused) - 1; i >= 0; i-- {
		refused = append(refused, j.refused[i])
	}
	since := int64(0)
	if j.on {
		since = j.started.Unix()
	}
	return map[string]any{"since": since, "down": j.down.Load(), "up": j.up.Load(), "open": open, "refused": refused}
}

func features() []string {
	f := []string{"tcp", "udp", "dns", "websocket"}
	if canPing(false) || canPing(true) {
		f = append(f, "icmp")
	}
	return f
}

func shown(host string, port int) string {
	if a, err := netip.ParseAddr(host); err == nil {
		return netip.AddrPortFrom(a, uint16(port)).String()
	}
	return host + ":" + itoa(port)
}
