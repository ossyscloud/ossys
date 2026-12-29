/* lwIP's options for tunneld (OSSys): no operating system (one thread, timers polled), IPv4 and IPv6 with TCP, UDP,
   raw sockets for ICMP and ICMPv6 and the DNS client, on the one interface there is, wg0 (WireGuard, wireguard-lwip). Memory is
   malloc's. Windows of 256 KiB each way, as the relay's, scaled. BSD-3-Clause, as OSSys. */
#ifndef LWIPOPTS_H
#define LWIPOPTS_H
#define NO_SYS 1
#define SYS_LIGHTWEIGHT_PROT 0
#define LWIP_NETCONN 0
#define LWIP_SOCKET 0
#define LWIP_IPV4 1
#define LWIP_IPV6 1
/* IPv6 on a point-to-point interface: addresses set by the configuration, valid at once (no duplicate detection, no
   router solicitation, no autoconfiguration, no multicast listeners, no zones); fragments both ways, as IPv4's. */
#define LWIP_IPV6_DUP_DETECT_ATTEMPTS 0
#define LWIP_IPV6_SEND_ROUTER_SOLICIT 0
#define LWIP_IPV6_AUTOCONFIG 0
#define LWIP_IPV6_ADDRESS_LIFETIMES 0
#define LWIP_IPV6_MLD 0
#define LWIP_IPV6_DHCP6 0
#define LWIP_IPV6_SCOPES 0
#define LWIP_IPV6_FRAG 1
#define LWIP_IPV6_REASS 1
#define LWIP_ND6_QUEUEING 0
#define LWIP_IPV6_NUM_ADDRESSES 3
#define LWIP_ICMP6 1
#define LWIP_TCP 1
#define LWIP_UDP 1
#define LWIP_RAW 1
#define LWIP_ICMP 1
#define LWIP_DNS 1
#define LWIP_DHCP 0
#define LWIP_AUTOIP 0
#define LWIP_IGMP 0
#define LWIP_ARP 0
#define LWIP_ETHERNET 0
#define IP_REASSEMBLY 1
#define IP_FRAG 1
#define IP_FORWARD 0
#define LWIP_WND_SCALE 1
#define TCP_RCV_SCALE 3
#define TCP_MSS 1380
#define TCP_WND (256 * 1024)
#define TCP_SND_BUF (256 * 1024)
#define TCP_SND_QUEUELEN 1024
/* (lwIP wants the low-water mark below a u16_t with room for four segments.) */
#define TCP_SNDLOWAT (0xffff - 4 * TCP_MSS - 1)
#define MEMP_NUM_TCP_SEG 1024
#define TCP_QUEUE_OOSEQ 1
#define TCP_OOSEQ_MAX_BYTES (512 * 1024)
#define LWIP_TCP_KEEPALIVE 1
/* A port that takes connections in (tunneld.c's L frame) holds this many half-open ones at most, not any number. */
#define TCP_LISTEN_BACKLOG 1
#define SO_REUSE 1
/* TCP's timers every 100 ms (lwIP's default is 250): a retransmission timeout is counted in steps of twice this, so a
   packet lost at the end of a burst through the relay is sent again after a few hundred milliseconds, not over one
   second (measured on 25 Dec 2026: three such stalls in 24 runs of a 4 MB echo before, none of them in 24 after). */
#define TCP_TMR_INTERVAL 100
#define MEMP_NUM_TCP_PCB 256
#define MEMP_NUM_UDP_PCB 64
#define MEMP_NUM_RAW_PCB 16
#define MEMP_NUM_REASSDATA 16
/* A UDP datagram of 64 KiB is about 47 fragments at MTU 1420, 53 at 1280 (lwIP's default, 10, would drop one over 14 KB). */
#define IP_REASS_MAX_PBUFS 128
#define MEMP_NUM_SYS_TIMEOUT 32
#define PBUF_POOL_SIZE 64
#define MEM_LIBC_MALLOC 1
#define MEMP_MEM_MALLOC 1
#define MEM_ALIGNMENT 4
#define LWIP_STATS 0
#define LWIP_NETIF_STATUS_CALLBACK 0
#define LWIP_NETIF_LINK_CALLBACK 0
#define LWIP_HAVE_LOOPIF 0
#define LWIP_NETIF_LOOPBACK 0
#define LWIP_SINGLE_NETIF 1
#define LWIP_TIMERS 1
#define CHECKSUM_GEN_IP 1
#define CHECKSUM_CHECK_IP 1
#define CHECKSUM_CHECK_TCP 1
#define CHECKSUM_CHECK_UDP 1
#define DNS_TABLE_SIZE 8
#define DNS_MAX_SERVERS 2
/* Random numbers (initial sequence numbers, ports, DNS ids) from the system's (getentropy). */
unsigned int tunneld_random(void);
#define LWIP_RAND() ((u32_t)tunneld_random())
#endif
