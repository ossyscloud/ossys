package network

import (
	"syscall"

	"golang.org/x/sys/windows"
)

// (Winsock's own numbers: the names of syscall's E... constants are not what a socket answers with on Windows.)
var errnos = map[syscall.Errno]int{
	windows.WSAECONNREFUSED: refused, windows.WSAENETUNREACH: netUnreachable, windows.WSAENETDOWN: netUnreachable,
	windows.WSAEHOSTUNREACH: hostUnreachable, windows.WSAEHOSTDOWN: hostUnreachable, windows.WSAETIMEDOUT: timedOut,
	windows.WSAECONNRESET: reset, windows.WSAENETRESET: reset, windows.WSAECONNABORTED: reset, windows.WSAESHUTDOWN: reset,
	windows.WSAEACCES: denied, windows.WSAEINVAL: invalid, windows.WSAEMFILE: tooMany, windows.WSAEADDRINUSE: addressInUse,
	windows.WSAEADDRNOTAVAIL: hostUnreachable,
}
