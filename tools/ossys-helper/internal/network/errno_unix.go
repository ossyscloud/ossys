//go:build !windows

package network

import "syscall"

var errnos = map[syscall.Errno]int{
	syscall.ECONNREFUSED: refused, syscall.ENETUNREACH: netUnreachable, syscall.ENETDOWN: netUnreachable,
	syscall.EHOSTUNREACH: hostUnreachable, syscall.EHOSTDOWN: hostUnreachable, syscall.ETIMEDOUT: timedOut,
	syscall.ECONNRESET: reset, syscall.ECONNABORTED: reset, syscall.EPIPE: reset, syscall.EACCES: denied, syscall.EPERM: denied,
	syscall.EINVAL: invalid, syscall.EMFILE: tooMany, syscall.ENFILE: tooMany, syscall.EADDRINUSE: addressInUse,
}
