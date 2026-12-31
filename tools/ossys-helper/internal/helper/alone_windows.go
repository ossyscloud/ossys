package helper

import (
	"syscall"

	"golang.org/x/sys/windows"
)

// alone: on Windows another program could otherwise listen on the same port beside this one and take its connections.
func alone(_, _ string, c syscall.RawConn) error {
	const exclusive = ^4 // SO_EXCLUSIVEADDRUSE
	var err error
	if e := c.Control(func(fd uintptr) {
		err = windows.SetsockoptInt(windows.Handle(fd), windows.SOL_SOCKET, exclusive, 1)
	}); e != nil {
		return e
	}
	return err
}
