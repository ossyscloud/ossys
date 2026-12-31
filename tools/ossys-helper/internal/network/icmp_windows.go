package network

import (
	"encoding/binary"
	"net/netip"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Ping by Windows' own ICMP calls (iphlpapi.dll), which need no administrator.
var (
	iphlpapi        = windows.NewLazySystemDLL("iphlpapi.dll")
	icmpCreateFile  = iphlpapi.NewProc("IcmpCreateFile")
	icmp6CreateFile = iphlpapi.NewProc("Icmp6CreateFile")
	icmpCloseHandle = iphlpapi.NewProc("IcmpCloseHandle")
	icmpSendEcho    = iphlpapi.NewProc("IcmpSendEcho")
	icmp6SendEcho2  = iphlpapi.NewProc("Icmp6SendEcho2")
)

func canPing(six bool) bool {
	if six {
		return icmp6SendEcho2.Find() == nil
	}
	return icmpSendEcho.Find() == nil
}

// sockaddr_in6 as Icmp6SendEcho2 takes it.
type address6 struct {
	family uint16
	port   uint16
	flow   uint32
	addr   [16]byte
	scope  uint32
}

// What an answer's status is, among those worth telling apart (ipexport.h).
func echoStatus(status uint32) error {
	switch status {
	case 0:
		return nil
	case 11002:
		return failure{netUnreachable, "the network cannot be reached"}
	case 11003, 11004, 11005:
		return failure{hostUnreachable, "the host cannot be reached"}
	case 11010, 11013, 11014:
		return failure{timedOut, "no reply"}
	}
	return failure{failed, "the ping failed"}
}

func ping(to netip.Addr, wait time.Duration, _ uint16, size int) (time.Duration, byte, netip.Addr, error) {
	data := make([]byte, max(size, 1))
	for i := range data {
		data[i] = byte(i)
	}
	// (Room for one reply: its structure, what was sent, an ICMP error's 8 bytes and an IO_STATUS_BLOCK.)
	reply := make([]byte, 64+len(data)+8+16+64)
	ms := uintptr(max(wait.Milliseconds(), 1))
	start := time.Now()
	if to.Is6() {
		h, _, err := icmp6CreateFile.Call()
		if syscall.Handle(h) == syscall.InvalidHandle {
			return 0, 0, to, err
		}
		defer icmpCloseHandle.Call(h)
		from, dest := address6{family: windows.AF_INET6}, address6{family: windows.AF_INET6, addr: to.As16()}
		n, _, err := icmp6SendEcho2.Call(h, 0, 0, 0, uintptr(unsafe.Pointer(&from)), uintptr(unsafe.Pointer(&dest)),
			uintptr(unsafe.Pointer(&data[0])), uintptr(size), 0, uintptr(unsafe.Pointer(&reply[0])), uintptr(len(reply)), ms)
		took := time.Since(start)
		if n == 0 {
			return 0, 0, to, sendEchoError(err)
		}
		// ICMPV6_ECHO_REPLY: IPV6_ADDRESS_EX, packed (port 2, flow 4, address 16, scope 4), then, aligned, the status.
		if err := echoStatus(binary.LittleEndian.Uint32(reply[28:])); err != nil {
			return 0, 0, to, err
		}
		return took, 0, netip.AddrFrom16([16]byte(reply[6:22])), nil
	}
	h, _, err := icmpCreateFile.Call()
	if syscall.Handle(h) == syscall.InvalidHandle {
		return 0, 0, to, err
	}
	defer icmpCloseHandle.Call(h)
	four := to.As4()
	n, _, err := icmpSendEcho.Call(h, uintptr(binary.LittleEndian.Uint32(four[:])), uintptr(unsafe.Pointer(&data[0])), uintptr(size), 0,
		uintptr(unsafe.Pointer(&reply[0])), uintptr(len(reply)), ms)
	took := time.Since(start)
	if n == 0 {
		return 0, 0, to, sendEchoError(err)
	}
	// ICMP_ECHO_REPLY: address 4, status 4, round trip 4, size 2, reserved 2, a pointer, then the options, whose first byte is the time-to-live.
	if err := echoStatus(binary.LittleEndian.Uint32(reply[4:])); err != nil {
		return 0, 0, to, err
	}
	return took, reply[16+unsafe.Sizeof(uintptr(0))], netip.AddrFrom4([4]byte(reply[:4])), nil
}

func sendEchoError(err error) error {
	if no, ok := err.(syscall.Errno); ok && no >= 11000 && no < 11100 {
		return echoStatus(uint32(no))
	}
	return failure{failed, "the ping failed"}
}
