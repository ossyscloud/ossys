#include "probe.h"
#include "absent.h"
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <net/if.h>
#include <ifaddrs.h>
#include <pwd.h>
#include <grp.h>
#include <poll.h>
#include <sys/select.h>
#include <sys/uio.h>

int main(void) {
  AREA("sys"); int r;
  { int bad = 0; char list[2000] = ""; for (unsigned i = 0; i < sizeof absent_ / sizeof *absent_; i++) { errno = 0; long x = syscall(absent_[i].nr, 0, 0, 0, 0, 0, 0); if (!(x == -1 && errno == ENOSYS)) { bad++; char b[40]; snprintf(b, sizeof b, " %s=%ld/%d", absent_[i].name, x, errno); if (strlen(list) < 1900) strcat(list, b); } }
    PROBE("absent-calls-all-ENOSYS", bad == 0, "%d of %d do something else:%s", bad, (int)(sizeof absent_ / sizeof *absent_), list); }
  AREA("fcntl");
  { int fd = open("/tmp/fl", O_RDWR | O_CREAT, 0644); struct flock fl = {F_WRLCK, SEEK_SET, 0, 0, 0};
    r = fcntl(fd, F_SETLK, &fl); PROBE("F_SETLK", r == 0, "r %d errno %d", r, errno); r = fcntl(fd, F_GETLK, &fl); PROBE("F_GETLK", r == 0, "r %d errno %d", r, errno);
    r = fcntl(fd, F_SETLKW, &fl); PROBE("F_SETLKW", r == 0, "r %d errno %d", r, errno); r = fcntl(fd, F_OFD_SETLK, &fl); NOTE("F_OFD_SETLK", "r %d errno %d", r, errno);
    r = lockf(fd, F_TLOCK, 0); PROBE("lockf", r == 0, "r %d errno %d", r, errno);
    r = flock(fd, LOCK_EX); PROBE("flock-EX", r == 0, "r %d errno %d", r, errno);
    int fd2 = open("/tmp/fl", O_RDWR); r = flock(fd2, LOCK_EX | LOCK_NB); PROBE("flock-second-opener-excluded", r < 0 && errno == EWOULDBLOCK, "r %d errno %d (two opens of one file both got the lock)", r, errno);
    r = fcntl(fd, F_SETOWN, getpid()); PROBE("F_SETOWN", r == 0, "r %d errno %d", r, errno); r = fcntl(fd, F_GETOWN); NOTE("F_GETOWN", "r %d", r);
    int pp[2]; pipe(pp); r = fcntl(pp[0], F_SETPIPE_SZ, 1 << 20); PROBE("F_SETPIPE_SZ", r > 0, "r %d errno %d", r, errno);
    { int q[2]; pipe(q); r = fcntl(q[0], F_GETPIPE_SZ); PROBE("F_GETPIPE_SZ-default", r == 65536, "r %d errno %d", r, errno);
      r = fcntl(q[1], F_SETPIPE_SZ, 5000); PROBE("F_SETPIPE_SZ-round", r == 8192 && fcntl(q[0], F_GETPIPE_SZ) == 8192, "r %d errno %d (rounded up to a power of two of pages)", r, errno);
      r = fcntl(q[1], F_SETPIPE_SZ, 0); PROBE("F_SETPIPE_SZ-zero", r == 4096, "r %d errno %d (a page at least)", r, errno);
      r = fcntl(q[1], F_SETPIPE_SZ, 2 << 20); PROBE("F_SETPIPE_SZ-EPERM", r < 0 && errno == EPERM, "r %d errno %d (past 1 MiB, unprivileged)", r, errno);
      static char z[1 << 20]; fcntl(q[1], F_SETPIPE_SZ, 65536); write(q[1], z, 20000);
      r = fcntl(q[1], F_SETPIPE_SZ, 4096); PROBE("F_SETPIPE_SZ-EBUSY", r < 0 && errno == EBUSY, "r %d errno %d (more is waiting than it would hold)", r, errno);
      close(q[0]); close(q[1]); pipe(q);
      fcntl(q[1], F_SETPIPE_SZ, 1 << 20); fcntl(q[1], F_SETFL, O_NONBLOCK); ssize_t w = write(q[1], z, 1 << 20);
      PROBE("F_SETPIPE_SZ-1MiB-nonblocking-write", w == 1 << 20, "wrote %zd errno %d", w, errno);
      close(q[0]); close(q[1]); }
    r = fcntl(fd, F_GETFL); PROBE("F_GETFL-access-mode", (r & O_ACCMODE) == O_RDWR, "flags %x", r);
    r = fcntl(fd, F_SETFD, FD_CLOEXEC); PROBE("F_SETFD", r == 0 && fcntl(fd, F_GETFD) == FD_CLOEXEC, "r %d", r);
    r = fcntl(fd, F_DUPFD, 200); PROBE("F_DUPFD-min", r == 200, "r %d", r); r = fcntl(fd, 9999); PROBE("bad-cmd-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    r = fcntl(77, F_GETFD); PROBE("bad-fd-EBADF", r < 0 && errno == EBADF, "r %d errno %d", r, errno);
    r = fcntl(fd, F_ADD_SEALS, 0); NOTE("F_ADD_SEALS", "r %d errno %d", r, errno); }
  AREA("ioctl");
  { int fd = open("/tmp/fl", O_RDWR); int n = -1; r = ioctl(fd, FIONREAD, &n); PROBE("FIONREAD-file", r == 0, "r %d errno %d", r, errno);
    r = ioctl(fd, FIOCLEX); PROBE("FIOCLEX-file", r == 0, "r %d errno %d", r, errno); r = ioctl(fd, FIONBIO, &(int){1}); PROBE("FIONBIO-file", r == 0, "r %d errno %d", r, errno);
    r = ioctl(fd, TCGETS, &(char[64]){0}); PROBE("TCGETS-on-file-ENOTTY", r < 0 && errno == ENOTTY, "r %d errno %d", r, errno); }
  AREA("net");
  { int s = socket(AF_INET, SOCK_STREAM, 0); PROBE("socket-tcp", s >= 0, "errno %d", errno); if (s >= 0) close(s);
    s = socket(AF_INET, SOCK_DGRAM, 0); PROBE("socket-udp", s >= 0, "errno %d", errno); if (s >= 0) close(s);
    s = socket(AF_INET6, SOCK_STREAM, 0); PROBE("socket-tcp6", s >= 0, "errno %d", errno); if (s >= 0) close(s);
    s = socket(AF_UNIX, SOCK_STREAM, 0); PROBE("socket-AF_UNIX-stream", s >= 0, "errno %d", errno); if (s >= 0) close(s);
    s = socket(AF_UNIX, SOCK_DGRAM, 0); PROBE("socket-AF_UNIX-dgram", s >= 0, "errno %d", errno); if (s >= 0) close(s);
    int sv[2]; r = socketpair(AF_UNIX, SOCK_STREAM, 0, sv); PROBE("socketpair", r == 0, "r %d errno %d", r, errno);
    { char pk[8] = {0}; write(sv[0], "peek", 4); int n1 = recv(sv[1], pk, 8, MSG_PEEK), n2 = recv(sv[1], pk, 8, 0);
      PROBE("MSG_PEEK-unix-stream", n1 == 4 && n2 == 4 && !memcmp(pk, "peek", 4), "peek %d then %d errno %d", n1, n2, errno); }
    { /* a named datagram socket: a datagram from another named one, peeked at, then read with its sender's address */
      unlink("/tmp/sw-dg"); unlink("/tmp/sw-dg2"); struct sockaddr_un ua = {AF_UNIX, "/tmp/sw-dg"}, ub = {AF_UNIX, "/tmp/sw-dg2"}, from; socklen_t fl = sizeof from;
      int d1 = socket(AF_UNIX, SOCK_DGRAM, 0), d2 = socket(AF_UNIX, SOCK_DGRAM, 0); r = bind(d1, (void *)&ua, sizeof ua); bind(d2, (void *)&ub, sizeof ub);
      PROBE("bind-AF_UNIX-dgram", r == 0, "r %d errno %d", r, errno);
      char dg[8] = {0}; int n0 = sendto(d2, "dgram", 5, 0, (void *)&ua, sizeof ua), n1 = recv(d1, dg, 8, MSG_PEEK), n2 = recvfrom(d1, dg, 8, 0, (void *)&from, &fl);
      PROBE("sendto-AF_UNIX-dgram", n0 == 5 && n1 == 5 && n2 == 5 && !memcmp(dg, "dgram", 5) && !strcmp(from.sun_path, "/tmp/sw-dg2"), "sent %d peek %d got %d from %s errno %d", n0, n1, n2, n2 > 0 ? from.sun_path : "-", errno);
      close(d1); close(d2); unlink("/tmp/sw-dg"); unlink("/tmp/sw-dg2"); }
    s = socket(AF_INET, SOCK_RAW, IPPROTO_ICMP); NOTE("socket-raw", "fd %d errno %d", s, errno);
    s = socket(AF_NETLINK, SOCK_RAW, 0); PROBE("socket-AF_NETLINK-route", s >= 0, "fd %d errno %d", s, errno); if (s >= 0) close(s);
    s = socket(AF_NETLINK, SOCK_RAW, 9); PROBE("socket-AF_NETLINK-other-protocol-refused", s < 0 && errno == EPROTONOSUPPORT, "fd %d errno %d", s, errno);
    { /* network interfaces: loopback, through netlink (getifaddrs, if_nameindex) and SIOCGIF* (if_nametoindex) */
      struct ifaddrs *ifa; int v4 = 0, v6 = 0, link = 0; r = getifaddrs(&ifa);
      if (r == 0) { for (struct ifaddrs *p = ifa; p; p = p->ifa_next) if (!strcmp(p->ifa_name, "lo") && p->ifa_addr) {
          if (p->ifa_addr->sa_family == AF_INET) v4 = ((struct sockaddr_in *)p->ifa_addr)->sin_addr.s_addr == htonl(INADDR_LOOPBACK) && (p->ifa_flags & IFF_LOOPBACK);
          if (p->ifa_addr->sa_family == AF_INET6) v6 = IN6_IS_ADDR_LOOPBACK(&((struct sockaddr_in6 *)p->ifa_addr)->sin6_addr);
          if (p->ifa_addr->sa_family == AF_PACKET) link = 1; }
        freeifaddrs(ifa); }
      PROBE("getifaddrs-loopback", r == 0 && v4 && v6 && link, "r %d errno %d v4 %d v6 %d link %d", r, errno, v4, v6, link);
      struct if_nameindex *ni = if_nameindex(); PROBE("if_nameindex-lo", ni && ni[0].if_index == 1 && !strcmp(ni[0].if_name, "lo") && ni[1].if_index == 0, "%p", (void *)ni); if (ni) if_freenameindex(ni);
      char name[IF_NAMESIZE] = ""; unsigned i = if_nametoindex("lo");
      PROBE("if_nametoindex-lo", i == 1 && if_nametoindex("nosuch0") == 0, "lo %u", i);
      PROBE("if_indextoname-1", if_indextoname(1, name) && !strcmp(name, "lo"), "%s", name);
      int u = socket(AF_INET, SOCK_DGRAM, 0); struct ifreq q; memset(&q, 0, sizeof q); strcpy(q.ifr_name, "lo"); r = ioctl(u, SIOCGIFFLAGS, &q);
      PROBE("SIOCGIFFLAGS-lo", r == 0 && (q.ifr_flags & (IFF_UP | IFF_LOOPBACK)) == (IFF_UP | IFF_LOOPBACK), "r %d flags %x", r, q.ifr_flags); close(u);
      int fd = open("/proc/net/dev", O_RDONLY); char buf[512] = ""; if (fd >= 0) { read(fd, buf, sizeof buf - 1); close(fd); }
      PROBE("proc-net-dev-lo", strstr(buf, "    lo: ") != 0, "fd %d", fd); }
    s = socket(AF_INET, SOCK_STREAM, 0); struct sockaddr_in sa = {AF_INET, htons(0), {htonl(INADDR_LOOPBACK)}}; r = bind(s, (void *)&sa, sizeof sa); NOTE("bind-loopback", "r %d errno %d", r, errno);
    r = listen(s, 5); PROBE("listen", r == 0, "r %d errno %d", r, errno); close(s);
    struct addrinfo *ai = 0, hint = {0}; hint.ai_family = AF_INET; r = getaddrinfo("localhost", "80", &hint, &ai); PROBE("getaddrinfo-localhost", r == 0, "r %d (%s)", r, gai_strerror(r));
    struct hostent *he = gethostbyname("localhost"); PROBE("gethostbyname-localhost", he != 0, "h_errno %d", h_errno);
    struct servent *se = getservbyname("http", "tcp"); PROBE("getservbyname-http", se && ntohs(se->s_port) == 80, "got %p", (void *)se);
    struct protoent *pe = getprotobyname("tcp"); PROBE("getprotobyname-tcp", pe != 0, "no /etc/protocols");
    char ip[INET6_ADDRSTRLEN]; struct in_addr ia; PROBE("inet_pton", inet_pton(AF_INET, "10.1.2.3", &ia) == 1 && inet_ntop(AF_INET, &ia, ip, sizeof ip) && !strcmp(ip, "10.1.2.3"), "bad"); }
  AREA("ids");
  { struct passwd *pw = getpwuid(getuid()); PROBE("getpwuid-self", pw != 0, "uid %d not in /etc/passwd", getuid()); if (pw) NOTE("passwd-entry", "%s home %s shell %s", pw->pw_name, pw->pw_dir, pw->pw_shell);
    pw = getpwnam("root"); PROBE("getpwnam-root", pw != 0, "no root in /etc/passwd"); struct group *gr = getgrgid(getgid()); PROBE("getgrgid-self", gr != 0, "gid %d not in /etc/group", getgid());
    char *ln = getlogin(); NOTE("getlogin", "%s", ln ? ln : "(null)"); NOTE("LOGNAME", "%s", getenv("LOGNAME") ? getenv("LOGNAME") : "(unset)");
    NOTE("env", "HOME=%s PATH=%s SHELL=%s USER=%s TERM=%s", getenv("HOME") ? getenv("HOME") : "-", getenv("PATH") ? getenv("PATH") : "-", getenv("SHELL") ? getenv("SHELL") : "-", getenv("USER") ? getenv("USER") : "-", getenv("TERM") ? getenv("TERM") : "-"); }
  AREA("poll");
  { int a[2], b[2]; pipe(a); pipe(b); struct pollfd pf[2] = {{a[0], POLLIN, 0}, {b[0], POLLIN, 0}}; struct timespec t0, t1; 
    pid_t p = fork(); if (p == 0) { usleep(100000); write(b[1], "x", 1); _exit(0); }
    clock_gettime(CLOCK_MONOTONIC, &t0); r = poll(pf, 2, 3000); clock_gettime(CLOCK_MONOTONIC, &t1); long long took = (t1.tv_sec - t0.tv_sec) * 1000LL + (t1.tv_nsec - t0.tv_nsec) / 1000000;
    PROBE("poll-two-fds-second-ready", r == 1 && (pf[1].revents & POLLIN), "r %d rev %x/%x", r, pf[0].revents, pf[1].revents); NOTE("poll-two-fds-latency", "%lld ms for a 100 ms wait (granularity of the multi-fd re-check)", took); waitpid(p, 0, 0);
    fd_set rs; FD_ZERO(&rs); FD_SET(a[0], &rs); struct timeval tv = {0, 30000}; r = select(a[0] + 1, &rs, 0, 0, &tv); PROBE("select-timeout-0", r == 0, "r %d", r);
    r = poll((void *)0, 0, 20); PROBE("poll-no-fds-sleeps", r == 0, "r %d errno %d", r, errno);
    struct pollfd bad = {999, POLLIN, 0}; r = poll(&bad, 1, 0); PROBE("poll-POLLNVAL", r == 1 && (bad.revents & POLLNVAL), "r %d rev %x", r, bad.revents);
    struct pollfd reg = {open("/etc/passwd", O_RDONLY), POLLIN | POLLOUT, 0}; r = poll(&reg, 1, 0); PROBE("poll-regular-file-ready", r == 1 && (reg.revents & (POLLIN | POLLOUT)) == (POLLIN | POLLOUT), "r %d rev %x", r, reg.revents); }
  return 0;
}
