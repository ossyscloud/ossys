//go:build !windows

package helper

import "syscall"

func alone(_, _ string, _ syscall.RawConn) error { return nil }
