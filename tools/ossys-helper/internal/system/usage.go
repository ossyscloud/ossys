package system

import (
	"runtime"
	"sync"
	"time"

	"ossys-helper/internal/helper"
)

// The processor's use is the difference between two looks at its times.
var looks struct {
	sync.Mutex
	at         time.Time
	idle, all  uint64
	percentage int
}

// Usage says how busy the computer is, its graphics cards only if they are wanted. Nothing is measured but when it is called.
func (s *System) Usage(wanted bool) *helper.Usage {
	l := &looks
	l.Lock()
	defer l.Unlock()
	if since := time.Since(l.at); since > 500*time.Millisecond {
		idle, all := times()
		if all <= l.all || idle < l.idle || since > 10*time.Second {
			l.percentage = -1
		} else {
			l.percentage = int(100 - min(100, (idle-l.idle)*100/(all-l.all)))
		}
		l.at, l.idle, l.all = time.Now(), idle, all
	}
	u := &helper.Usage{CPU: l.percentage, Threads: runtime.NumCPU(), Cards: []helper.Card{}}
	u.Memory, u.Used = memory()
	if wanted {
		u.Cards = append(u.Cards, cards()...)
	}
	return u
}
