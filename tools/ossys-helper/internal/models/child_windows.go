package models

import (
	"fmt"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// child is the one program the app runs, Ollama, with whatever it starts itself. All of it is in a job object that Windows
// ends when its last handle is closed, and this app has the only one: so it ends when the app does, however that is.
type child struct {
	cmd  *exec.Cmd
	gone chan struct{}
	once sync.Once
	job  windows.Handle
}

// launch starts it with no window, stopped, and lets it run once it is in the job, so that nothing of it is ever outside.
func launch(cmd *exec.Cmd) (*child, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		return nil, err
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_SUSPENDED}
	if err := cmd.Start(); err != nil {
		windows.CloseHandle(job)
		return nil, err
	}
	c := &child{cmd: cmd, gone: make(chan struct{}), job: job}
	if err := c.release(); err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		windows.CloseHandle(job)
		return nil, err
	}
	go func() {
		cmd.Wait()
		c.end()
		close(c.gone)
	}()
	return c, nil
}

func (c *child) release() error {
	id := uint32(c.cmd.Process.Pid)
	p, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, id)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(p)
	if err := windows.AssignProcessToJobObject(c.job, p); err != nil {
		return err
	}
	all, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(all)
	t := windows.ThreadEntry32{}
	t.Size = uint32(unsafe.Sizeof(t))
	for err = windows.Thread32First(all, &t); err == nil; err = windows.Thread32Next(all, &t) {
		if t.OwnerProcessID != id {
			continue
		}
		h, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, t.ThreadID)
		if err != nil {
			return err
		}
		_, err = windows.ResumeThread(h)
		windows.CloseHandle(h)
		return err
	}
	return fmt.Errorf("its first thread was not found (%v)", err)
}

// end ends it and all it started.
func (c *child) end() {
	c.once.Do(func() {
		windows.TerminateJobObject(c.job, 1)
		windows.CloseHandle(c.job)
	})
}

var memoryStatus = windows.NewLazySystemDLL("kernel32.dll").NewProc("GlobalMemoryStatusEx")

// memory is how much main memory this computer has, 0 if it does not say.
func memory() int64 {
	var s struct { // MEMORYSTATUSEX
		length, load                                                              uint32
		total, free, totalPage, freePage, totalVirtual, freeVirtual, freeExtended uint64
	}
	s.length = uint32(unsafe.Sizeof(s))
	if ok, _, _ := memoryStatus.Call(uintptr(unsafe.Pointer(&s))); ok == 0 {
		return 0
	}
	return int64(s.total)
}

func room(folder string) (int64, error) {
	var free uint64
	err := windows.GetDiskFreeSpaceEx(windows.StringToUTF16Ptr(folder), &free, nil, nil)
	return int64(free), err
}
