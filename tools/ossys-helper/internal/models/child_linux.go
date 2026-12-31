package models

import (
	"os/exec"
	"runtime"
	"syscall"
	"time"
)

// child is the one program the app runs, Ollama, with whatever it starts itself: it ends when the app does, however that is.
type child struct {
	cmd  *exec.Cmd
	gone chan struct{}
}

// launch starts it in a process group of its own; the kernel tells it to end if this app is gone (it then ends its own).
func launch(cmd *exec.Cmd) (*child, error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGTERM}
	c, started := &child{cmd: cmd, gone: make(chan struct{})}, make(chan error)
	go func() {
		runtime.LockOSThread() // (that signal is sent when the thread that started it ends, not the program)
		defer runtime.UnlockOSThread()
		err := cmd.Start()
		started <- err
		if err == nil {
			cmd.Wait()
			close(c.gone)
		}
	}()
	return c, <-started
}

// end ends it and all it started: asked, and after a while made to.
func (c *child) end() {
	group := -c.cmd.Process.Pid
	syscall.Kill(group, syscall.SIGTERM)
	go func() {
		select {
		case <-c.gone:
		case <-time.After(5 * time.Second):
		}
		syscall.Kill(group, syscall.SIGKILL)
	}()
}

// memory is how much main memory this computer has, 0 if it does not say.
func memory() int64 {
	var s syscall.Sysinfo_t
	if syscall.Sysinfo(&s) != nil {
		return 0
	}
	return int64(s.Totalram) * int64(s.Unit)
}

func room(folder string) (int64, error) {
	var s syscall.Statfs_t
	if err := syscall.Statfs(folder, &s); err != nil {
		return 0, err
	}
	return int64(s.Bavail) * s.Bsize, nil
}
