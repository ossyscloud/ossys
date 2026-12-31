package network

import (
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// The user's list of allowed addresses. It comes on top of the policy: what that refuses, no entry opens.

const (
	numbersKept = 4096          // numbers whose names are remembered, so that a connection to one can be told by its name
	namesEach   = 16            // of each
	namesFor    = 2 * time.Hour // since it was last looked up: longer than a name's own time, as programs keep numbers longer
)

// entry is one line of the list: a name with * anywhere, a number, or a range of them; and a port, 0 for any.
type entry struct {
	text  string // as it is kept and shown
	name  string // in small letters and in its own script, or a number with * in it; "" with a range
	nets  netip.Prefix
	port  int
	notes []string // what the user should know of it
	also  string   // a second entry that they may want
}

// readEntry makes one of what was typed or pasted.
func readEntry(typed string) (entry, error) {
	bad := func(why string) (entry, error) { return entry{}, failure{invalid, why} }
	s := strings.TrimSpace(typed)
	e := entry{}
	if _, rest, ok := strings.Cut(s, "://"); ok {
		s = rest
	}
	if p, err := netip.ParsePrefix(s); err == nil {
		e.nets, s = p.Masked(), ""
	} else if host, path, ok := strings.Cut(s, "/"); ok {
		s = host // (what a page's address has after it cannot be told apart: the tab says so)
		if _, err := strconv.Atoi(path); err == nil && (strings.Contains(host, ":") || numeric(host)) {
			return bad("'" + short(typed) + "' is not a range")
		}
	}
	if s == "" && !e.nets.IsValid() {
		return bad("there is no address in '" + short(typed) + "'")
	}
	if s != "" {
		if at := strings.LastIndex(s, "@"); at >= 0 {
			s = s[at+1:]
		}
		if a, err := netip.ParseAddr(strings.Trim(s, "[]")); err == nil {
			s = "[" + a.String() + "]" // (one of IPv6 has colons of its own)
		}
		host, port := s, ""
		if at := strings.LastIndex(s, ":"); at > strings.LastIndex(s, "]") {
			host, port = s[:at], s[at+1:]
		}
		if port != "" && port != "*" {
			n, err := strconv.Atoi(port)
			if err != nil || n < 1 || n > 65535 {
				return bad("'" + port + "' is not a port")
			}
			e.port = n
		}
		if a, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
			a = a.WithZone("").Unmap()
			e.nets = netip.PrefixFrom(a, a.BitLen())
		} else {
			if _, err := cleanName([]byte(host)); err != nil || strings.ContainsAny(host, "[]:/\\?#%,;\"'<>") {
				return bad("'" + short(typed) + "' is not a host name, an address or a range")
			}
			if e.name = plainName(host); strings.Trim(e.name, ".") == "" {
				return bad("'" + short(typed) + "' is not a host name")
			}
		}
	}
	switch {
	case e.name != "":
		e.text = e.name
		if e.port != 0 {
			e.text += ":" + itoa(e.port)
		}
		e.look()
	case e.port != 0:
		e.text = netip.AddrPortFrom(e.nets.Addr(), uint16(e.port)).String()
	case e.nets.IsSingleIP():
		e.text = e.nets.Addr().String()
	default:
		e.text = e.nets.String()
	}
	if e.nets.IsValid() && (in(refused4, e.nets.Addr()) || (e.nets.Addr().Is6() && !public6.Contains(e.nets.Addr()))) {
		e.notes = append(e.notes, "This is on your home network, or this computer: it also needs the choice above that opens that.")
	}
	return e, nil
}

func short(s string) string {
	if r := []rune(strings.TrimSpace(s)); len(r) > 60 {
		return string(r[:60]) + "..."
	}
	return strings.TrimSpace(s)
}

// look finds what of an entry may surprise: it covers other people's names, or not the one its writer thinks of.
func (e *entry) look() {
	note := func(s string) { e.notes = append(e.notes, s) }
	parts := strings.Split(e.name, ".")
	last := parts[len(parts)-1]
	switch first, rest, _ := strings.Cut(e.name, "."); {
	case strings.Trim(e.name, "*.") == "":
		note("This allows every address.")
	case numeric(e.name): // (part of a number)
	case strings.Contains(last, "*"):
		say := "Covers other people's names too"
		if stem := strings.TrimRight(e.name, "*."); stem != "" && !strings.Contains(stem, "*") {
			say += ", such as " + stem + ".example.com. Safer: " + stem + ".com, " + stem + ".co.uk and so on, each by itself"
		}
		note(say + ".")
	case first == "*" && !strings.Contains(rest, "."):
		note("Covers every name that ends in ." + rest + ".")
	case first == "*" && !strings.Contains(rest, "*"):
		note("Covers the names under " + rest + ", not " + rest + " itself.")
		e.also = rest
		if e.port != 0 {
			e.also += ":" + itoa(e.port)
		}
	case strings.HasPrefix(e.name, "*") && !strings.HasPrefix(e.name, "*."):
		stem := strings.TrimLeft(e.name, "*")
		note("Covers other people's names too, such as other" + stem + ". Safer: " + stem + " and *." + stem + ".")
	}
}

// numeric: a pattern of an IPv4 address, as 192.0.2.*.
func numeric(s string) bool { return strings.Trim(s, "0123456789.*") == "" }

// plainName is a name as it is compared: small letters, no last dot, each part in its own script.
func plainName(s string) string {
	parts := strings.Split(strings.TrimSuffix(strings.ToLower(s), "."), ".")
	for i, p := range parts {
		if code, ok := strings.CutPrefix(p, "xn--"); ok {
			if u, ok := unpuny(code); ok {
				parts[i] = strings.ToLower(u)
			}
		}
	}
	return strings.Join(parts, ".")
}

// unpuny reads a name's part written in Punycode (RFC 3492).
func unpuny(s string) (string, bool) {
	out, at := []rune{}, strings.LastIndex(s, "-")
	if at > 0 {
		out = []rune(s[:at])
	}
	n, i, bias := 128, 0, 72
	for p := at + 1; p < len(s); {
		old, w := i, 1
		for k := 36; ; k += 36 {
			if p >= len(s) {
				return "", false
			}
			d := 0
			switch c := s[p]; {
			case c >= 'a' && c <= 'z':
				d = int(c - 'a')
			case c >= '0' && c <= '9':
				d = int(c-'0') + 26
			default:
				return "", false
			}
			p++
			i += d * w
			t := min(max(k-bias, 1), 26)
			if d < t {
				break
			}
			if w *= 36 - t; w > 1<<26 || i > 1<<26 {
				return "", false
			}
		}
		// (the bias, as the RFC adapts it)
		delta := (i - old) / 2
		if old == 0 {
			delta = (i - old) / 700
		}
		delta += delta / (len(out) + 1)
		k := 0
		for ; delta > 35*26/2; k += 36 {
			delta /= 35
		}
		bias = k + 36*delta/(delta+38)
		n += i / (len(out) + 1)
		i %= len(out) + 1
		if !utf8.ValidRune(rune(n)) || !unicode.IsPrint(rune(n)) {
			return "", false
		}
		out = append(out[:i], append([]rune{rune(n)}, out[i:]...)...)
		i++
	}
	return string(out), true
}

// glob: whether a name is of a pattern in which * is any run of characters.
func glob(pattern, name string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return pattern == name
	}
	if !strings.HasPrefix(name, parts[0]) {
		return false
	}
	name = name[len(parts[0]):]
	for _, p := range parts[1 : len(parts)-1] {
		at := strings.Index(name, p)
		if at < 0 {
			return false
		}
		name = name[at+len(p):]
	}
	return strings.HasSuffix(name, parts[len(parts)-1])
}

func (e *entry) covers(name string, ip netip.Addr, port int) bool {
	if port != 0 && e.port != 0 && port != e.port {
		return false
	}
	if ip.IsValid() {
		return (e.nets.IsValid() && e.nets.Contains(ip)) || (e.name != "" && numeric(e.name) && glob(e.name, ip.String())) || strings.Trim(e.name, "*") == "" && e.name != ""
	}
	return e.name != "" && glob(e.name, name)
}

// list is the choice, the entries, and which names the numbers looked up here belong to.
type list struct {
	mu      sync.Mutex
	only    bool
	entries []entry
	names   map[netip.Addr]map[string]time.Time
}

func (l *list) set(only bool, texts []string) {
	entries := []entry{}
	for _, t := range texts {
		if e, err := readEntry(t); err == nil {
			entries = append(entries, e)
		}
	}
	l.mu.Lock()
	l.only, l.entries = only, entries
	l.mu.Unlock()
}

func (l *list) on() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.only
}

var notListed = failure{denied, "not on your list of allowed addresses in OSSys Helper"}

func (l *list) any(name string, ip netip.Addr, port int) bool {
	for i := range l.entries {
		if l.entries[i].covers(name, ip, port) {
			return true
		}
	}
	return false
}

// name: whether a name may be looked up, or (with a port) connected to.
func (l *list) name(name string, port int) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	ip, _ := netip.ParseAddr(name) // (a number, written as a name)
	if !l.only || l.any(plainName(name), ip.WithZone("").Unmap(), port) {
		return nil
	}
	return notListed
}

// number: whether an address may be reached: it is on the list, or it belongs to a name that is and was looked up here. `asked` is the
// name an open connection was asked for by, if any.
func (l *list) number(ip netip.Addr, port int, asked string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	ip = ip.WithZone("").Unmap()
	if !l.only || l.any("", ip, port) || (asked != "" && l.any(plainName(asked), netip.Addr{}, port)) {
		return nil
	}
	for name, at := range l.names[ip] {
		if time.Since(at) < namesFor && l.any(name, netip.Addr{}, port) {
			l.names[ip][name] = time.Now() // (in use: a tunnel's datagrams go on for days after its name was looked up)
			return nil
		}
	}
	return notListed
}

// found remembers what a name was found to be.
func (l *list) found(name string, all []netip.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.names == nil {
		l.names = map[netip.Addr]map[string]time.Time{}
	}
	name = plainName(name)
	for _, ip := range all {
		if l.names[ip] == nil {
			if len(l.names) >= numbersKept {
				dropOldest(l.names, func(m map[string]time.Time) (last time.Time) {
					for _, t := range m {
						if t.After(last) {
							last = t
						}
					}
					return
				})
			}
			l.names[ip] = map[string]time.Time{}
		}
		if _, here := l.names[ip][name]; !here && len(l.names[ip]) >= namesEach {
			dropOldest(l.names[ip], func(t time.Time) time.Time { return t })
		}
		l.names[ip][name] = time.Now()
	}
}

func dropOldest[K comparable, V any](m map[K]V, at func(V) time.Time) {
	var oldest K
	var when time.Time
	for k, v := range m {
		if t := at(v); when.IsZero() || t.Before(when) {
			oldest, when = k, t
		}
	}
	delete(m, oldest)
}
