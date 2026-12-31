package helper

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"ossys-helper/internal/ws"
)

const (
	helloWait   = 5 * time.Second
	wrongWait   = time.Second // before a wrong token is answered
	messageMost = 5 + 65536
)

func loopbackName(host string) bool {
	if host == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

func same(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

// Listen takes connections on 127.0.0.1 until the context ends. A port that is taken is tried again now and then.
func (a *App) Listen(ctx context.Context, listening func(port int)) {
	config := net.ListenConfig{Control: alone}
	for {
		l, err := config.Listen(ctx, "tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(a.port)))
		if err == nil {
			a.trouble("")
			port := l.Addr().(*net.TCPAddr).Port
			if listening != nil {
				listening(port)
			}
			s := &http.Server{Handler: a.handler(port), ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 16384, ErrorLog: log.New(io.Discard, "", 0)}
			stop := context.AfterFunc(ctx, func() { s.Close() })
			err = s.Serve(l)
			stop()
		}
		if ctx.Err() != nil {
			return
		}
		a.trouble("OSSys cannot reach this app: port %d of this computer cannot be used (%v). Another program may have it, or this app may be running twice.", a.port, err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
	}
}

// handler checks where a connection comes from before anything else is done with it. The Host must be this computer by a
// loopback name (so that a name of another site's that leads here gets nothing), and the Origin, which a browser sets
// and a page cannot, one the user said yes to; or, to ask for that, any secure site's.
func (a *App) handler(port int) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		host, p, err := net.SplitHostPort(r.Host)
		origins := r.Header.Values("Origin")
		pairs := r.URL.Path == pairPath
		var job Job
		for _, j := range a.jobs {
			if r.URL.Path == j.Path() {
				job = j
			}
		}
		status := 0
		switch {
		case err != nil, !loopbackName(strings.ToLower(host)), p != strconv.Itoa(port), len(origins) != 1:
			status = http.StatusForbidden
		case !(pairs && pairingOrigin(origins[0])) && !a.known(origins[0]):
			status = http.StatusForbidden
		case r.Method != http.MethodGet || r.ProtoMajor != 1:
			status = http.StatusBadRequest
		case job == nil && !pairs, r.URL.RawQuery != "":
			status = http.StatusNotFound
		case !a.room():
			status = http.StatusServiceUnavailable
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		defer a.leave()
		c, status := ws.Upgrade(w, r, messageMost)
		if c == nil {
			if status != 0 {
				w.WriteHeader(status)
			}
			return
		}
		if pairs {
			a.pairing(c, origins[0], r.UserAgent())
			return
		}
		a.opening(c, job, origins[0])
	})
}

func (a *App) known(origin string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, s := range a.kept.Sites {
		if s.Origin == origin {
			return true
		}
	}
	return false
}

func (a *App) room() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.waiting >= a.most {
		return false
	}
	a.waiting++
	return true
}

func (a *App) leave() {
	a.mu.Lock()
	a.waiting--
	a.mu.Unlock()
}

// Proof is the app's word that it is the one a site was paired with, for a challenge (PROTOCOL.md, "Proof"): made from
// what the app keeps, so that OSSys sends its token to no other program that has taken the port.
func Proof(hash string, challenge []byte) []byte {
	key, _ := base64.StdEncoding.DecodeString(hash)
	m := hmac.New(sha256.New, key)
	m.Write([]byte("OSSys Helper proof 1\x00"))
	m.Write(challenge)
	return m.Sum(nil)
}

// opening is how every job's connection begins: a challenge answered, if one is made; then HELLO, whose token must be one
// given to this site, for this job. Then the job has it.
func (a *App) opening(c *ws.Conn, job Job, origin string) {
	end := func(code, close int, why string) {
		c.Send(ws.Binary, append([]byte{OpError, 0, 0, 0, 0}, ErrorPayload(code, why)...))
		c.Close(close, why)
	}
	by := time.Now().Add(helloWait)
	proved := false
	for {
		m, text, err := c.Read(by)
		var breach ws.ProtocolError
		switch {
		case errors.Is(err, ws.ErrDeadline):
			end(codeAuth, 1008, "no HELLO within 5 seconds")
			return
		case errors.As(err, &breach):
			end(codeInvalid, breach.Code, breach.Reason)
			return
		case err != nil:
			c.Close(1000, "")
			return
		case text || len(m) < 6 || (m[0] != OpHello && (m[0] != OpChallenge || proved)):
			end(codeInvalid, 1002, "the first message must be HELLO")
			return
		}
		if m[0] == OpChallenge {
			// (32 bytes, then the id the site was given with its token.)
			proved = true
			hash := ""
			a.mu.Lock()
			if s := a.kept.site(string(m[min(len(m), 37):])); s != nil && s.Origin == origin && len(m) > 37 {
				hash = s.Hash
			}
			a.mu.Unlock()
			if hash == "" {
				end(codeAuth, 1008, Name+" does not know this browser: pair again")
				return
			}
			if c.Send(ws.Binary, []byte{OpProof, 0, 0, 0, 0}, Proof(hash, m[5:37])) != nil {
				return
			}
			continue
		}
		version, hash := int(m[5]), TokenHash(string(m[6:]))
		l := &live{job: job.Name(), c: c}
		may := false
		a.mu.Lock()
		for _, s := range a.kept.Sites {
			if same(s.Hash, hash) && s.Origin == origin {
				l.site, may = s.ID, s.may(job.Name())
			}
		}
		speaks := false
		for _, v := range job.Protocols() {
			speaks = speaks || v == version
		}
		on := a.running[job.Name()]
		if l.site != "" && may && speaks && on {
			a.live[l] = true
		}
		paused := a.paused
		a.mu.Unlock()
		switch {
		case l.site == "":
			time.Sleep(wrongWait)
			end(codeAuth, 1008, "wrong token")
		case !speaks:
			end(codeUnsupported, 1008, job.Title()+" of "+Name+" "+a.Version+" does not speak version "+strconv.Itoa(version)+" of its protocol: one of OSSys and "+Name+" is older than the other needs")
		case !may:
			end(codeDenied, 1008, "this site may not use "+job.Title()+" (in "+Name+", under Sites)")
		case !on && paused:
			end(codeDenied, 1008, Name+" is paused")
		case !on:
			end(codeDenied, 1008, job.Title()+" is off in "+Name)
		default:
			job.Serve(c)
			a.mu.Lock()
			delete(a.live, l)
			a.mu.Unlock()
			c.Close(1000, "")
		}
		return
	}
}
