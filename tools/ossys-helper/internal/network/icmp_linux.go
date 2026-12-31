package network

import (
	"encoding/binary"
	"math/rand/v2"
	"net/netip"
	"syscall"
	"time"
)

// Ping by Linux's unprivileged ICMP sockets, where the system's settings allow them (net.ipv4.ping_group_range).

func pingSocket(six bool) (int, error) {
	if six {
		return syscall.Socket(syscall.AF_INET6, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, syscall.IPPROTO_ICMPV6)
	}
	return syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, syscall.IPPROTO_ICMP)
}

func canPing(six bool) bool {
	fd, err := pingSocket(six)
	if err != nil {
		return false
	}
	syscall.Close(fd)
	return true
}

// ping sends one echo request and waits for its answer: how long it took, its time-to-live (0: not known) and who answered.
func ping(to netip.Addr, wait time.Duration, sequence uint16, size int) (time.Duration, byte, netip.Addr, error) {
	six := to.Is6()
	fd, err := pingSocket(six)
	if err != nil {
		return 0, 0, to, err
	}
	defer syscall.Close(fd)
	request, reply := byte(8), byte(0)
	var sa syscall.Sockaddr
	if six {
		request, reply = 128, 129
		sa = &syscall.SockaddrInet6{Addr: to.As16()}
		syscall.SetsockoptInt(fd, syscall.IPPROTO_IPV6, syscall.IPV6_RECVHOPLIMIT, 1)
	} else {
		sa = &syscall.SockaddrInet4{Addr: to.As4()}
		syscall.SetsockoptInt(fd, syscall.IPPROTO_IP, syscall.IP_RECVTTL, 1)
	}
	packet := make([]byte, 8+size)
	packet[0] = request
	binary.BigEndian.PutUint16(packet[6:], sequence)
	for i := 8; i < len(packet); i++ {
		packet[i] = byte(i)
	}
	mark := rand.Uint64()
	if size >= 8 {
		binary.LittleEndian.PutUint64(packet[8:], mark)
	}
	start := time.Now()
	if err := syscall.Sendto(fd, packet, 0, sa); err != nil { // (the system writes the identifier and the checksum)
		return 0, 0, to, err
	}
	in, more := make([]byte, 65536), make([]byte, 512)
	for {
		left := wait - time.Since(start)
		if left <= 0 {
			return 0, 0, to, failure{timedOut, "no reply"}
		}
		tv := syscall.NsecToTimeval(int64(max(left, time.Millisecond)))
		syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
		n, extra, _, from, err := syscall.Recvmsg(fd, in, more, 0)
		if err == syscall.EAGAIN || err == syscall.EINTR {
			continue
		}
		if err != nil {
			return 0, 0, to, err
		}
		took := time.Since(start)
		if n < 8 || in[0] != reply || binary.BigEndian.Uint16(in[6:]) != sequence || (size >= 8 && (n < 16 || binary.LittleEndian.Uint64(in[8:]) != mark)) {
			continue
		}
		ttl := byte(0)
		if said, err := syscall.ParseSocketControlMessage(more[:extra]); err == nil {
			for _, m := range said {
				if (m.Header.Level == syscall.IPPROTO_IP || m.Header.Level == syscall.IPPROTO_IPV6) && len(m.Data) >= 4 {
					ttl = m.Data[0]
				}
			}
		}
		who := to
		switch a := from.(type) {
		case *syscall.SockaddrInet4:
			who = netip.AddrFrom4(a.Addr)
		case *syscall.SockaddrInet6:
			who = netip.AddrFrom16(a.Addr)
		}
		return took, ttl, who, nil
	}
}
