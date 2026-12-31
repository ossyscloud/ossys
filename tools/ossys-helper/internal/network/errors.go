package network

import (
	"context"
	"errors"
	"net"
	"os"
	"strings"
	"syscall"
)

// The protocol's error codes (tools/ossys-netd/PROTOCOL.md).
const (
	refused = iota + 1
	netUnreachable
	hostUnreachable
	timedOut
	reset
	notFound
	denied
	invalid
	auth
	unsupported
	tooMany
	addressInUse
	failed
)

// failure is an error with the protocol's code and words for people.
type failure struct {
	code int
	why  string
}

func (f failure) Error() string { return f.why }

// told gives the code and the words for any error.
func told(err error) (int, string) {
	var f failure
	if errors.As(err, &f) {
		return f.code, f.why
	}
	var dns *net.DNSError
	if errors.As(err, &dns) {
		switch {
		case dns.IsNotFound:
			return notFound, "there is no such name"
		case dns.IsTimeout:
			return timedOut, "the name lookup timed out"
		}
		return failed, "the name lookup failed"
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return timedOut, "timed out"
	}
	var no syscall.Errno
	if errors.As(err, &no) {
		if code, ok := errnos[no]; ok {
			return code, no.Error()
		}
		return failed, no.Error()
	}
	var late net.Error
	if errors.As(err, &late) && late.Timeout() {
		return timedOut, "timed out"
	}
	return failed, strings.TrimSpace(err.Error())
}
