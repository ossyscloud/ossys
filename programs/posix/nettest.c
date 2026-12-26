/* nettest: exercises sockets in the POSIX personality (the Net module behind them).

   nettest <tcp-echo-port> <udp-echo-port> <closed-port> [name-that-resolves [name-that-does-not]]
   nettest loopback

   The ports are of servers on 127.0.0.1 that the test that runs this started: one echoing
   TCP, one echoing UDP datagrams, and one where nothing listens. `loopback` tries TCP between
   programs here: listen, accept and connect on 127.0.0.1, ::1 and localhost. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/ip_icmp.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static struct sockaddr_in loopback(int port) {
    struct sockaddr_in a;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    return a;
}

static int tcp(int port) {
    struct sockaddr_in a = loopback(port);
    int s = socket(AF_INET, SOCK_STREAM, 0);
    if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof a) != 0) return -1;
    return s;
}

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}

static volatile sig_atomic_t alarmed;
static void on_alarm(int sig) { (void)sig; alarmed++; }

/* TCP between programs here: nothing of it goes to the Net module's transports. */
static int loopback_tests(void) {
    char buf[4096];
    socklen_t len;
    int v = 1, n;
    struct sockaddr_in a = loopback(0), got;
    int l = socket(AF_INET, SOCK_STREAM, 0);
    CHECK("SO_REUSEADDR is accepted", setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &v, sizeof v) == 0);
    CHECK("bind to 127.0.0.1, port 0", bind(l, (struct sockaddr *)&a, sizeof a) == 0);
    len = sizeof got;
    CHECK("getsockname gives the port chosen", getsockname(l, (struct sockaddr *)&got, &len) == 0 && got.sin_port != 0 && got.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
    int port = ntohs(got.sin_port);
    CHECK("listen", listen(l, 8) == 0);
    len = sizeof v;
    CHECK("SO_ACCEPTCONN and SO_DOMAIN", getsockopt(l, SOL_SOCKET, SO_ACCEPTCONN, &v, &len) == 0 && v == 1 && getsockopt(l, SOL_SOCKET, SO_DOMAIN, &v, &len) == 0 && v == AF_INET);
    len = sizeof got;
    CHECK("getsockname after listen", getsockname(l, (struct sockaddr *)&got, &len) == 0 && ntohs(got.sin_port) == port);
    int other = socket(AF_INET, SOCK_STREAM, 0);
    a = loopback(port);
    CHECK("a second bind to the port: EADDRINUSE", bind(other, (struct sockaddr *)&a, sizeof a) < 0 && errno == EADDRINUSE);
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    CHECK("and to 0.0.0.0 on it", bind(other, (struct sockaddr *)&a, sizeof a) < 0 && errno == EADDRINUSE);
    close(other);

    int c = socket(AF_INET, SOCK_STREAM, 0);
    a = loopback(port);
    CHECK("connect to 127.0.0.1", connect(c, (struct sockaddr *)&a, sizeof a) == 0);
    struct sockaddr_in cl, peer;
    len = sizeof cl;
    CHECK("the client's getsockname: 127.0.0.1 and a port", getsockname(c, (struct sockaddr *)&cl, &len) == 0 && cl.sin_family == AF_INET && cl.sin_addr.s_addr == htonl(INADDR_LOOPBACK) && cl.sin_port != 0);
    len = sizeof peer;
    CHECK("the client's getpeername", getpeername(c, (struct sockaddr *)&peer, &len) == 0 && ntohs(peer.sin_port) == port);
    len = sizeof peer;
    int s = accept(l, (struct sockaddr *)&peer, &len);
    CHECK("accept gives the client's address", s >= 0 && len == sizeof peer && peer.sin_port == cl.sin_port && peer.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
    len = sizeof got;
    CHECK("the accepted socket's getsockname", getsockname(s, (struct sockaddr *)&got, &len) == 0 && ntohs(got.sin_port) == port);
    v = 1;
    CHECK("TCP_NODELAY on a loopback connection", setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &v, sizeof v) == 0);
    CHECK("data one way", write(c, "ping", 4) == 4 && read(s, buf, sizeof buf) == 4 && memcmp(buf, "ping", 4) == 0);
    CHECK("and the other", send(s, "pong", 4, 0) == 4 && recv(c, buf, sizeof buf, 0) == 4 && memcmp(buf, "pong", 4) == 0);
    CHECK("shutdown(SHUT_WR): the far end reads the end", shutdown(c, SHUT_WR) == 0 && read(s, buf, sizeof buf) == 0);
    CHECK("and still writes back (half-close)", write(s, "late", 4) == 4 && read(c, buf, sizeof buf) == 4);
    close(s);
    CHECK("the far end gone: end of file", read(c, buf, sizeof buf) == 0);
    close(c);

    /* Non-blocking connect and accept, poll, select and epoll on the listener. */
    int nl = fcntl(l, F_GETFL);
    fcntl(l, F_SETFL, nl | O_NONBLOCK);
    CHECK("a non-blocking accept with none waiting: EAGAIN", accept(l, NULL, NULL) < 0 && errno == EAGAIN);
    struct pollfd p = { l, POLLIN, 0 };
    CHECK("poll: the listener not readable with none waiting", poll(&p, 1, 0) == 0);
    c = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    CHECK("a non-blocking connect: EINPROGRESS", connect(c, (struct sockaddr *)&a, sizeof a) < 0 && errno == EINPROGRESS);
    struct pollfd cp = { c, POLLOUT, 0 };
    len = sizeof v;
    CHECK("then writable, SO_ERROR 0", poll(&cp, 1, 5000) == 1 && (cp.revents & POLLOUT) && getsockopt(c, SOL_SOCKET, SO_ERROR, &v, &len) == 0 && v == 0);
    CHECK("poll: the listener readable", poll(&p, 1, 5000) == 1 && (p.revents & POLLIN));
    fd_set rd;
    FD_ZERO(&rd);
    FD_SET(l, &rd);
    struct timeval tv = { 1, 0 };
    CHECK("select: the listener readable", select(l + 1, &rd, NULL, NULL, &tv) == 1 && FD_ISSET(l, &rd));
    int ep = epoll_create1(0);
    struct epoll_event ev = { .events = EPOLLIN, .data.fd = l }, out[2];
    epoll_ctl(ep, EPOLL_CTL_ADD, l, &ev);
    CHECK("epoll: the listener readable", epoll_wait(ep, out, 2, 1000) == 1 && out[0].data.fd == l);
    s = accept4(l, NULL, NULL, SOCK_NONBLOCK);
    CHECK("accept4 with SOCK_NONBLOCK", s >= 0 && (fcntl(s, F_GETFL) & O_NONBLOCK));
    ev.data.fd = s;
    epoll_ctl(ep, EPOLL_CTL_ADD, s, &ev);
    CHECK("epoll: nothing to read yet", epoll_wait(ep, out, 2, 0) == 0);
    CHECK("epoll: the connection readable once written to", write(c, "e", 1) == 1 && epoll_wait(ep, out, 2, 1000) == 1 && out[0].data.fd == s && read(s, buf, 1) == 1);
    close(ep);

    /* Back-pressure: a writer that does not wait fills the connection, and is writable again once it is read. */
    static char big[1 << 16];
    size_t filled = 0;
    while ((n = write(c, big, sizeof big)) > 0) filled += n;
    CHECK("a full connection: EAGAIN", n < 0 && errno == EAGAIN && filled > 0);
    cp.events = POLLOUT;
    CHECK("not writable while full", poll(&cp, 1, 0) == 0);
    size_t drained = 0;
    while (drained < filled && (n = read(s, buf, sizeof buf)) > 0) drained += n;
    CHECK("all of it arrives, and it is writable again", drained == filled && poll(&cp, 1, 1000) == 1 && (cp.revents & POLLOUT));
    close(c);
    signal(SIGPIPE, SIG_IGN);
    CHECK("writing to a connection whose far end has closed: EPIPE", write(s, "x", 1) < 0 && errno == EPIPE);
    close(s);

    /* Another process connects, and the connection outlives a fork of the listener's. */
    int fresh = socket(AF_INET, SOCK_STREAM, 0), fe = epoll_create1(0);
    struct epoll_event fev = { .events = EPOLLOUT, .data.fd = fresh };
    int fadded = epoll_ctl(fe, EPOLL_CTL_ADD, fresh, &fev) == 0;
    pid_t child = fork();
    if (child == 0) {
        int k = socket(AF_INET, SOCK_STREAM, 0), e = epoll_create1(0);
        struct sockaddr_in t = loopback(port);
        struct epoll_event le = { .events = EPOLLOUT, .data.fd = fresh };
        if (epoll_ctl(e, EPOLL_CTL_ADD, fresh, &le) != 0) _exit(2);
        _exit(connect(k, (struct sockaddr *)&t, sizeof t) == 0 && write(k, "from child", 10) == 10 ? 0 : 1);
    }
    p.events = POLLIN;
    poll(&p, 1, 5000);
    s = accept(l, NULL, NULL);
    n = s >= 0 ? read(s, buf, sizeof buf) : -1;
    int status = -1;
    waitpid(child, &status, 0);
    close(fresh);
    close(fe);
    CHECK("a connection from another process (epoll takes a socket made, and one handed on)", fadded && n == 10 && memcmp(buf, "from child", 10) == 0 && WIFEXITED(status) && WEXITSTATUS(status) == 0);
    close(s);
    close(l);
    c = socket(AF_INET, SOCK_STREAM, 0);
    CHECK("the listener closed: ECONNREFUSED at once", connect(c, (struct sockaddr *)&a, sizeof a) < 0 && errno == ECONNREFUSED);
    close(c);

    /* IPv6: ::1, and a listener on :: that IPv4 reaches too. */
    struct sockaddr_in6 a6, g6;
    memset(&a6, 0, sizeof a6);
    a6.sin6_family = AF_INET6;
    a6.sin6_addr = in6addr_any;
    l = socket(AF_INET6, SOCK_STREAM, 0);
    v = 0;
    setsockopt(l, IPPROTO_IPV6, IPV6_V6ONLY, &v, sizeof v);
    len = sizeof g6;
    CHECK("bind and listen on [::], port 0", bind(l, (struct sockaddr *)&a6, sizeof a6) == 0 && listen(l, 4) == 0 && getsockname(l, (struct sockaddr *)&g6, &len) == 0 && g6.sin6_port != 0);
    a6.sin6_addr = in6addr_loopback;
    a6.sin6_port = g6.sin6_port;
    c = socket(AF_INET6, SOCK_STREAM, 0);
    CHECK("connect to [::1]", connect(c, (struct sockaddr *)&a6, sizeof a6) == 0);
    len = sizeof g6;
    s = accept(l, (struct sockaddr *)&g6, &len);
    CHECK("accepted from ::1", s >= 0 && g6.sin6_family == AF_INET6 && IN6_IS_ADDR_LOOPBACK(&g6.sin6_addr));
    close(s);
    close(c);
    a = loopback(ntohs(a6.sin6_port));
    c = socket(AF_INET, SOCK_STREAM, 0);
    CHECK("IPv4 reaches the listener on [::]", connect(c, (struct sockaddr *)&a, sizeof a) == 0);
    len = sizeof g6;
    s = accept(l, (struct sockaddr *)&g6, &len);
    CHECK("accepted from ::ffff:127.0.0.1", s >= 0 && IN6_IS_ADDR_V4MAPPED(&g6.sin6_addr) && g6.sin6_addr.s6_addr[12] == 127);
    close(s);
    close(c);

    /* localhost, by getaddrinfo (from /etc/hosts), as a client tries it: each address in turn. */
    struct addrinfo hints = { 0 }, *res = NULL, *r;
    hints.ai_socktype = SOCK_STREAM;
    char ps[8];
    snprintf(ps, sizeof ps, "%d", ntohs(a6.sin6_port));
    CHECK("getaddrinfo(localhost) without the network", getaddrinfo("localhost", ps, &hints, &res) == 0 && res);
    int reached = 0;
    for (r = res; r && !reached; r = r->ai_next) {
        c = socket(r->ai_family, SOCK_STREAM, 0);
        if (connect(c, r->ai_addr, r->ai_addrlen) == 0) reached = 1;
        close(c);
    }
    if (res) freeaddrinfo(res);
    CHECK("a connection to localhost", reached);
    close(l);

    /* A bind elsewhere listens on loopback only, and says what was asked. */
    l = socket(AF_INET, SOCK_STREAM, 0);
    a = loopback(0);
    a.sin_addr.s_addr = htonl(0x0a000005);
    len = sizeof got;
    CHECK("a bind to 10.0.0.5 listens, and getsockname says 10.0.0.5", bind(l, (struct sockaddr *)&a, sizeof a) == 0 && listen(l, 1) == 0 && getsockname(l, (struct sockaddr *)&got, &len) == 0 && got.sin_addr.s_addr == htonl(0x0a000005));
    a = loopback(ntohs(got.sin_port));
    c = socket(AF_INET, SOCK_STREAM, 0);
    CHECK("and 127.0.0.1 reaches it", connect(c, (struct sockaddr *)&a, sizeof a) == 0);
    close(c);
    close(l);
    l = socket(AF_INET, SOCK_STREAM, 0);
    len = sizeof got;
    CHECK("listen without bind: the any-address and a port", listen(l, 1) == 0 && getsockname(l, (struct sockaddr *)&got, &len) == 0 && got.sin_port != 0 && got.sin_addr.s_addr == 0);
    close(l);

    if (failures) { printf("nettest: %d failed\n", failures); return 1; }
    printf("nettest: all passed\n");
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "loopback") == 0) return loopback_tests();
    if (argc < 4) { fprintf(stderr, "usage: nettest tcp-port udp-port closed-port [name [missing-name]]\n"); return 2; }
    int tport = atoi(argv[1]), uport = atoi(argv[2]), closed = atoi(argv[3]);
    const char *name = argc > 4 ? argv[4] : NULL, *missing = argc > 5 ? argv[5] : NULL;
    char buf[4096];
    struct sockaddr_in a, got;
    socklen_t len;
    int s, n, v;

    /* --- Stream sockets -------------------------------------------------------------------- */
    s = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    CHECK("socket with SOCK_NONBLOCK and SOCK_CLOEXEC", s >= 0 && (fcntl(s, F_GETFL) & O_NONBLOCK) && (fcntl(s, F_GETFD) & FD_CLOEXEC));
    struct stat st;
    CHECK("fstat says it is a socket", fstat(s, &st) == 0 && S_ISSOCK(st.st_mode));
    CHECK("lseek on a socket is ESPIPE", lseek(s, 0, SEEK_SET) < 0 && errno == ESPIPE);
    close(s);
    s = socket(16, SOCK_RAW, 0);
    CHECK("socket(AF_NETLINK, NETLINK_ROUTE) is a socket; other netlink protocols are refused", s >= 0 && fstat(s, &st) == 0 && S_ISSOCK(st.st_mode) && socket(16, SOCK_RAW, 9) < 0 && errno == EPROTONOSUPPORT);
    if (s >= 0) close(s);
    CHECK("a raw socket needs privilege", socket(AF_INET, SOCK_RAW, IPPROTO_ICMP) < 0 && errno == EPERM);

    s = tcp(tport);
    CHECK("a blocking connect to the TCP echo server", s >= 0);
    CHECK("write then read", write(s, "hello", 5) == 5 && read(s, buf, sizeof buf) == 5 && memcmp(buf, "hello", 5) == 0);
    CHECK("send then recv", send(s, "again", 5, 0) == 5 && recv(s, buf, sizeof buf, 0) == 5 && memcmp(buf, "again", 5) == 0);
    send(s, "peek", 4, 0);
    usleep(50000);
    CHECK("recv with MSG_PEEK leaves the data there", recv(s, buf, 2, MSG_PEEK) == 2 && memcmp(buf, "pe", 2) == 0 && recv(s, buf, sizeof buf, 0) == 4 && memcmp(buf, "peek", 4) == 0);
    CHECK("recv with MSG_DONTWAIT when there is nothing: EAGAIN", recv(s, buf, sizeof buf, MSG_DONTWAIT) < 0 && errno == EAGAIN);
    struct iovec iov[2] = { { "wri", 3 }, { "tev", 3 } };
    CHECK("writev", writev(s, iov, 2) == 6);
    char x[3], y[3];
    struct iovec in[2] = { { x, 3 }, { y, 3 } };
    usleep(50000);
    CHECK("readv", readv(s, in, 2) == 6 && memcmp(x, "wri", 3) == 0 && memcmp(y, "tev", 3) == 0);
    len = sizeof got;
    CHECK("getpeername", getpeername(s, (struct sockaddr *)&got, &len) == 0 && len == sizeof got && got.sin_family == AF_INET && ntohs(got.sin_port) == tport && got.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
    len = sizeof got;
    CHECK("getsockname", getsockname(s, (struct sockaddr *)&got, &len) == 0 && got.sin_family == AF_INET);
    v = 1;
    CHECK("SO_REUSEADDR, SO_KEEPALIVE and TCP_NODELAY are accepted",
          setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &v, sizeof v) == 0 && setsockopt(s, SOL_SOCKET, SO_KEEPALIVE, &v, sizeof v) == 0 &&
          setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &v, sizeof v) == 0);
    len = sizeof v;
    CHECK("TCP_NODELAY reads back", getsockopt(s, IPPROTO_TCP, TCP_NODELAY, &v, &len) == 0 && v == 1);
    len = sizeof v;
    CHECK("SO_TYPE is SOCK_STREAM", getsockopt(s, SOL_SOCKET, SO_TYPE, &v, &len) == 0 && v == SOCK_STREAM);
    len = sizeof v;
    CHECK("SO_ERROR is 0", getsockopt(s, SOL_SOCKET, SO_ERROR, &v, &len) == 0 && v == 0);
    struct timeval tv = { 0, 150000 };
    CHECK("SO_RCVTIMEO is accepted", setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv) == 0);
    double t0 = now_ms();
    n = recv(s, buf, sizeof buf, 0);
    double waited = now_ms() - t0;
    CHECK("SO_RCVTIMEO: a receive gives up with EAGAIN when the time is up", n < 0 && errno == EAGAIN && waited >= 120 && waited < 3000);
    struct timeval back;
    len = sizeof back;
    CHECK("SO_RCVTIMEO reads back", getsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &back, &len) == 0 && back.tv_sec == 0 && back.tv_usec == 150000);
    tv.tv_usec = 0;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    n = 0;
    CHECK("FIONREAD with nothing waiting", ioctl(s, FIONREAD, &n) == 0 && n == 0);
    CHECK("listen on a connected socket: EINVAL", listen(s, 1) < 0 && errno == EINVAL);
    CHECK("accept on a socket not listening: EINVAL", accept(s, NULL, NULL) < 0 && errno == EINVAL);

    /* dup and fork share the connection. */
    int d = dup(s);
    CHECK("a dup'ed socket writes to the same connection", write(d, "dup", 3) == 3 && read(s, buf, sizeof buf) == 3 && memcmp(buf, "dup", 3) == 0);
    close(d);
    pid_t child = fork();
    if (child == 0) { _exit(write(s, "child", 5) == 5 ? 0 : 1); }
    int status = -1;
    waitpid(child, &status, 0);
    n = read(s, buf, sizeof buf);
    CHECK("a forked child writes to its parent's socket", WIFEXITED(status) && WEXITSTATUS(status) == 0 && n == 5 && memcmp(buf, "child", 5) == 0);

    /* A signal ends a blocking receive with EINTR. */
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_alarm;
    sigaction(SIGALRM, &sa, NULL);
    struct itimerval it = { { 0, 0 }, { 0, 200000 } };
    setitimer(ITIMER_REAL, &it, NULL);
    n = recv(s, buf, sizeof buf, 0);
    CHECK("a signal interrupts a blocking recv (EINTR)", n < 0 && errno == EINTR && alarmed == 1);

    CHECK("shutdown(SHUT_WR): the far end sees the end, and so do we", shutdown(s, SHUT_WR) == 0 && read(s, buf, sizeof buf) == 0);
    signal(SIGPIPE, SIG_IGN);
    CHECK("writing after shutdown is EPIPE", write(s, "x", 1) < 0 && errno == EPIPE);
    close(s);

    a = loopback(closed);
    s = socket(AF_INET, SOCK_STREAM, 0);
    CHECK("connect where nothing listens: ECONNREFUSED", connect(s, (struct sockaddr *)&a, sizeof a) < 0 && errno == ECONNREFUSED);
    close(s);

    /* Non-blocking connects. */
    s = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    a = loopback(tport);
    CHECK("a non-blocking connect is EINPROGRESS", connect(s, (struct sockaddr *)&a, sizeof a) < 0 && errno == EINPROGRESS);
    struct pollfd p = { s, POLLOUT, 0 };
    len = sizeof v;
    CHECK("poll says when it is writable, and SO_ERROR is 0",
          poll(&p, 1, 5000) == 1 && (p.revents & POLLOUT) && getsockopt(s, SOL_SOCKET, SO_ERROR, &v, &len) == 0 && v == 0);
    CHECK("a write on the non-blocking socket", write(s, "nb", 2) == 2);
    p.events = POLLIN;
    CHECK("poll for readable", poll(&p, 1, 5000) == 1 && (p.revents & POLLIN) && read(s, buf, sizeof buf) == 2);
    CHECK("a read with nothing there: EAGAIN", read(s, buf, sizeof buf) < 0 && errno == EAGAIN);

    /* Many bytes, both ways at once, driven by poll: what a terminal session does. */
    {
        static char out[1 << 20], back[1 << 20];
        for (int i = 0; i < (int)sizeof out; i++) out[i] = (char)(i * 7 + (i >> 9));
        size_t sent = 0, recvd = 0;
        double start = now_ms();
        while (recvd < sizeof out && now_ms() - start < 20000) {
            struct pollfd q = { s, (short)(POLLIN | (sent < sizeof out ? POLLOUT : 0)), 0 };
            if (poll(&q, 1, 1000) <= 0) continue;
            if (q.revents & POLLOUT) { n = write(s, out + sent, sizeof out - sent); if (n > 0) sent += n; }
            if (q.revents & POLLIN) { n = read(s, back + recvd, sizeof back - recvd); if (n > 0) recvd += n; }
        }
        CHECK("a megabyte through the echo server, both ways at once", recvd == sizeof out && memcmp(out, back, sizeof out) == 0);
    }
    close(s);

    s = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    a = loopback(closed);
    connect(s, (struct sockaddr *)&a, sizeof a);
    p.fd = s;
    p.events = POLLOUT;
    len = sizeof v;
    CHECK("a refused non-blocking connect: poll, then SO_ERROR says ECONNREFUSED",
          poll(&p, 1, 5000) == 1 && (p.revents & (POLLOUT | POLLERR)) && getsockopt(s, SOL_SOCKET, SO_ERROR, &v, &len) == 0 && v == ECONNREFUSED);
    close(s);

    /* select and poll over a socket and a pipe together. */
    {
        int fds[2];
        pipe(fds);
        s = tcp(tport);
        write(s, "sel", 3);
        fd_set rd;
        FD_ZERO(&rd);
        FD_SET(fds[0], &rd);
        FD_SET(s, &rd);
        struct timeval wait = { 5, 0 };
        n = select((s > fds[0] ? s : fds[0]) + 1, &rd, NULL, NULL, &wait);
        CHECK("select over a pipe and a socket: only the socket is ready", n == 1 && FD_ISSET(s, &rd) && !FD_ISSET(fds[0], &rd));
        read(s, buf, sizeof buf);
        write(fds[1], "p", 1);
        struct pollfd two[2] = { { fds[0], POLLIN, 0 }, { s, POLLIN, 0 } };
        n = poll(two, 2, 5000);
        CHECK("poll over the same two: only the pipe is ready", n == 1 && (two[0].revents & POLLIN) && two[1].revents == 0);
        struct pollfd none[2] = { { fds[0], POLLIN, 0 }, { s, POLLIN, 0 } };
        read(fds[0], buf, 1);
        t0 = now_ms();
        n = poll(none, 2, 100);
        CHECK("poll over the two with nothing to read times out", n == 0 && now_ms() - t0 >= 80);
        fd_set wr;
        FD_ZERO(&wr);
        FD_SET(s, &wr);
        wait.tv_sec = 5;
        CHECK("select for writing on a connected socket", select(s + 1, NULL, &wr, NULL, &wait) == 1 && FD_ISSET(s, &wr));
        close(fds[0]);
        close(fds[1]);
        close(s);
    }

    /* --- Datagram sockets ------------------------------------------------------------------ */
    s = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in any = loopback(0);
    any.sin_addr.s_addr = htonl(INADDR_ANY);
    CHECK("bind a UDP socket to any port", bind(s, (struct sockaddr *)&any, sizeof any) == 0);
    a = loopback(uport);
    CHECK("sendto the UDP echo server", sendto(s, "datagram", 8, 0, (struct sockaddr *)&a, sizeof a) == 8);
    len = sizeof got;
    n = recvfrom(s, buf, sizeof buf, 0, (struct sockaddr *)&got, &len);
    CHECK("recvfrom gets it back, from the server", n == 8 && memcmp(buf, "datagram", 8) == 0 && ntohs(got.sin_port) == uport && got.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
    sendto(s, "truncated", 9, 0, (struct sockaddr *)&a, sizeof a);
    n = recv(s, buf, 4, MSG_TRUNC);
    CHECK("MSG_TRUNC gives a datagram's real size", n == 9 && memcmp(buf, "trun", 4) == 0);
    CHECK("connect a UDP socket", connect(s, (struct sockaddr *)&a, sizeof a) == 0);
    CHECK("then send and recv", send(s, "conn", 4, 0) == 4 && recv(s, buf, sizeof buf, 0) == 4 && memcmp(buf, "conn", 4) == 0);
    {
        struct iovec parts[2] = { { "msg", 3 }, { "hdr", 3 } };
        struct msghdr m;
        memset(&m, 0, sizeof m);
        m.msg_iov = parts;
        m.msg_iovlen = 2;
        CHECK("sendmsg gathers", sendmsg(s, &m, 0) == 6);
        char one[4], two[4];
        struct iovec into[2] = { { one, 2 }, { two, 4 } };
        struct sockaddr_in from;
        memset(&m, 0, sizeof m);
        m.msg_name = &from;
        m.msg_namelen = sizeof from;
        m.msg_iov = into;
        m.msg_iovlen = 2;
        n = recvmsg(s, &m, 0);
        CHECK("recvmsg scatters, and says who sent it", n == 6 && memcmp(one, "ms", 2) == 0 && memcmp(two, "ghdr", 4) == 0 && m.msg_namelen == sizeof from && ntohs(from.sin_port) == uport);
    }
    len = sizeof v;
    CHECK("SO_TYPE is SOCK_DGRAM", getsockopt(s, SOL_SOCKET, SO_TYPE, &v, &len) == 0 && v == SOCK_DGRAM);
    close(s);

    /* --- Names ----------------------------------------------------------------------------- */
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof hints);
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    CHECK("getaddrinfo(localhost) from /etc/hosts", getaddrinfo("localhost", "80", &hints, &res) == 0 && res &&
          ((struct sockaddr_in *)res->ai_addr)->sin_addr.s_addr == htonl(INADDR_LOOPBACK) && ntohs(((struct sockaddr_in *)res->ai_addr)->sin_port) == 80);
    if (res) freeaddrinfo(res);
    res = NULL;
    CHECK("getaddrinfo with a service name from /etc/services", getaddrinfo("127.0.0.1", "https", &hints, &res) == 0 && res && ntohs(((struct sockaddr_in *)res->ai_addr)->sin_port) == 443);
    if (res) freeaddrinfo(res);
    if (name) {
        res = NULL;
        memset(&hints, 0, sizeof hints);
        hints.ai_socktype = SOCK_STREAM;
        int e = getaddrinfo(name, NULL, &hints, &res);
        int four = 0;
        for (struct addrinfo *r = res; r; r = r->ai_next) if (r->ai_family == AF_INET) four++;
        printf("note getaddrinfo(%s): %s\n", name, e ? gai_strerror(e) : "found");
        CHECK("getaddrinfo of a name, through the DNS address in /etc/resolv.conf", e == 0 && four > 0);
        if (res) freeaddrinfo(res);
        struct hostent *h = gethostbyname(name);
        CHECK("gethostbyname of the same name", h && h->h_addrtype == AF_INET && h->h_addr_list[0]);
        if (h && h->h_addr_list[0]) {
            /* Connect to it: the test's name points at loopback. */
            struct sockaddr_in to = loopback(tport);
            memcpy(&to.sin_addr, h->h_addr_list[0], 4);
            int c = socket(AF_INET, SOCK_STREAM, 0);
            CHECK("connect to the address the name gave", c >= 0 && connect(c, (struct sockaddr *)&to, sizeof to) == 0 && write(c, "n", 1) == 1 && read(c, buf, 1) == 1);
            close(c);
        }
    }
    if (missing) {
        res = NULL;
        CHECK("getaddrinfo of a name that does not exist: EAI_NONAME", getaddrinfo(missing, NULL, NULL, &res) == EAI_NONAME);
    }

    /* --- ICMP ("ping sockets") ------------------------------------------------------------- */
    s = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP);
    if (s < 0) {
        printf("note no ICMP socket (errno %d: %s): no relay with ICMP\n", errno, strerror(errno));
    } else {
        unsigned char req[64] = { 0 }, rep[128];
        req[0] = ICMP_ECHO;
        req[6] = 0;
        req[7] = 42;
        memcpy(req + 8, "ossys ping data", 15);
        a = loopback(0);
        CHECK("sendto an ICMP echo request", sendto(s, req, 8 + 15, 0, (struct sockaddr *)&a, sizeof a) == 23);
        struct pollfd ip = { s, POLLIN, 0 };
        len = sizeof got;
        n = poll(&ip, 1, 5000) == 1 ? recvfrom(s, rep, sizeof rep, 0, (struct sockaddr *)&got, &len) : -1;
        CHECK("recvfrom the echo reply: type 0, the same sequence and data", n == 23 && rep[0] == ICMP_ECHOREPLY && rep[7] == 42 && memcmp(rep + 8, "ossys ping data", 15) == 0 && got.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
        close(s);
    }

    if (failures) { printf("nettest: %d failed\n", failures); return 1; }
    printf("nettest: all passed\n");
    return 0;
}
