package system

import (
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"

	"ossys-helper/internal/helper"
)

var (
	systemTimes  = kernel32.NewProc("GetSystemTimes")
	memoryStatus = kernel32.NewProc("GlobalMemoryStatusEx")

	// NVIDIA's own library, which its driver puts in Windows's system folder: taken from there alone, and absent without such a card.
	nvml       = windows.NewLazySystemDLL("nvml.dll")
	nvmlInit   = nvml.NewProc("nvmlInit_v2")
	nvmlCount  = nvml.NewProc("nvmlDeviceGetCount_v2")
	nvmlHandle = nvml.NewProc("nvmlDeviceGetHandleByIndex_v2")
	nvmlName   = nvml.NewProc("nvmlDeviceGetName")
	nvmlBusy   = nvml.NewProc("nvmlDeviceGetUtilizationRates")
	nvmlMemory = nvml.NewProc("nvmlDeviceGetMemoryInfo")

	nvidia = sync.OnceValue(func() bool {
		for _, p := range []*windows.LazyProc{nvmlInit, nvmlCount, nvmlHandle, nvmlName, nvmlBusy, nvmlMemory} {
			if p.Find() != nil {
				return false
			}
		}
		r, _, _ := nvmlInit.Call()
		return r == 0
	})
)

func times() (idle, all uint64) {
	var i, k, u windows.Filetime
	if r, _, _ := systemTimes.Call(uintptr(unsafe.Pointer(&i)), uintptr(unsafe.Pointer(&k)), uintptr(unsafe.Pointer(&u))); r == 0 {
		return 0, 0
	}
	n := func(f windows.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }
	return n(i), n(k) + n(u) // (the kernel's time has the idle time in it)
}

func memory() (all, used uint64) {
	var m struct {
		length, load                                        uint32
		all, free, allPage, freePage, allOwn, freeOwn, more uint64
	}
	m.length = uint32(unsafe.Sizeof(m))
	if r, _, _ := memoryStatus.Call(uintptr(unsafe.Pointer(&m))); r == 0 {
		return 0, 0
	}
	return m.all, m.all - min(m.all, m.free)
}

func cards() (out []helper.Card) {
	var count uint32
	if !nvidia() {
		return nil
	}
	if r, _, _ := nvmlCount.Call(uintptr(unsafe.Pointer(&count))); r != 0 {
		return nil
	}
	for i := range min(count, 4) {
		var card uintptr
		var name [96]byte
		var busy struct{ card, memory uint32 }
		var memory struct{ all, free, used uint64 }
		if r, _, _ := nvmlHandle.Call(uintptr(i), uintptr(unsafe.Pointer(&card))); r != 0 {
			continue
		}
		nvmlName.Call(card, uintptr(unsafe.Pointer(&name)), uintptr(len(name)))
		b, _, _ := nvmlBusy.Call(card, uintptr(unsafe.Pointer(&busy)))
		m, _, _ := nvmlMemory.Call(card, uintptr(unsafe.Pointer(&memory)))
		if b == 0 && m == 0 {
			out = append(out, helper.Card{Name: windows.ByteSliceToString(name[:]), Busy: int(busy.card), Memory: memory.all, Used: memory.used})
		}
	}
	return out
}
