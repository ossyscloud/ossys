/* ossys/websocket.h: a WebSocket as a file descriptor.
   Header only: the work is the POSIX personality's (packages/personalities/src/posix.ts, "WebSockets as
   descriptors") and the Net module's.

       #include <ossys/websocket.h>

       int ws = ossys_websocket_open("wss://example.org/chat", "chat", NULL, 30000, 0);
       if (ws < 0) { perror("wss://example.org/chat"); return 1; }
       write(ws, "hello", 5);                              // one text message
       struct pollfd p[2] = { { 0, POLLIN }, { ws, POLLIN } };
       poll(p, 2, -1);                                     // the terminal and the WebSocket together
       char buf[4096];
       int flags;
       ssize_t n = ossys_websocket_recv(ws, buf, sizeof buf, &flags);
       close(ws);                                          // closes it (1000), as the last descriptor goes

   The descriptor is a socket (fstat says so; SO_TYPE is SOCK_SEQPACKET). poll, select and epoll see it: readable
   while a message waits and once it has closed, writable while a send would be taken, POLLHUP once closed. dup,
   fork and exec carry it as they carry sockets; O_NONBLOCK (fcntl, FIONBIO, or the flag here) makes a read or a
   write that would wait fail with EAGAIN.

   Reading: each read (recv, recvmsg, ossys_websocket_recv) gives the next message, or the next piece of one when
   the buffer is shorter (at most 256 KiB at a time), never parts of two. recvmsg sets MSG_EOR in msg_flags when
   what it gave ends a message; ossys_websocket_recv also says whether the message is binary. 0 once the WebSocket
   has closed and everything that came before the close has been read; an empty message is also 0 bytes, which
   recvmsg tells apart by MSG_EOR (and ossys_websocket_recv by OSSYS_WEBSOCKET_CLOSED, set only at the close).

   Writing: each write (send, sendmsg's gathered buffers, ossys_websocket_send) sends one whole message, text or
   binary as chosen when the descriptor was made (OSSYS_WEBSOCKET_BINARY), or as ossys_websocket_send's flags say.
   send's MSG_MORE (or OSSYS_WEBSOCKET_MORE) sends a piece: the message goes on with the next write. A message may
   be up to 16 MiB (EMSGSIZE beyond); text must be UTF-8 (EINVAL). Once closing or closed: EPIPE, and SIGPIPE
   unless MSG_NOSIGNAL. shutdown(SHUT_WR) or ossys_websocket_close starts the closing handshake; close() of the last
   descriptor lets it go (closing it with 1000 if it is open).

   Errors of the opening: ECONNREFUSED (it could not be opened: in the browser alone no reason is given),
   EOPNOTSUPP (headers of its own need the ossys-netd helper), ENETUNREACH (ws: from an https: page, without the
   helper), ETIMEDOUT, EINVAL (not a ws: or wss: URL, or a subprotocol or header not allowed), ENETDOWN, EINTR. */
#ifndef OSSYS_WEBSOCKET_H
#define OSSYS_WEBSOCKET_H
#include <stddef.h>
#include <sys/types.h>
#include <unistd.h>

/* OSSys's own system call for WebSockets, and its operations. */
#define OSSYS_SYS_WEBSOCKET 1105
enum { OSSYS_WEBSOCKET_OPEN, OSSYS_WEBSOCKET_ADOPT, OSSYS_WEBSOCKET_RECV, OSSYS_WEBSOCKET_SEND, OSSYS_WEBSOCKET_CLOSE };
/* At opening (with O_NONBLOCK and O_CLOEXEC): write sends binary messages (text otherwise). At ossys_websocket_send: this
   message is binary; OSSYS_WEBSOCKET_MORE: more of it follows. From ossys_websocket_recv: binary; more of this message
   follows; closed (0 bytes, and nothing more will come). */
#define OSSYS_WEBSOCKET_BINARY 1
#define OSSYS_WEBSOCKET_MORE 2
#define OSSYS_WEBSOCKET_CLOSED 4

/** Opens a WebSocket to a ws: or wss: URL and waits until it is open (or `timeout_ms` has passed; 0: no limit of its own).
    `protocols`: subprotocols offered, separated by commas (NULL: none). `headers`: "Name: value" lines separated by
    newlines (NULL: none; they need the ossys-netd helper). `flags`: OSSYS_WEBSOCKET_BINARY, O_NONBLOCK, O_CLOEXEC.
    Its descriptor, or -1 (errno). */
static inline int ossys_websocket_open(const char *url, const char *protocols, const char *headers, int timeout_ms, int flags) {
  return (int)syscall(OSSYS_SYS_WEBSOCKET, OSSYS_WEBSOCKET_OPEN, url, protocols, headers, timeout_ms, flags);
}
/** Makes a descriptor of a WebSocket handle this process holds (one ossys_net_network_websocket_open gave): the handle is
    the descriptor's from then on, closed with it. -1 with EBADF if it is not a WebSocket, EBUSY if already a descriptor's. */
static inline int ossys_websocket_adopt(int handle, int flags) {
  return (int)syscall(OSSYS_SYS_WEBSOCKET, OSSYS_WEBSOCKET_ADOPT, handle, flags);
}
/** Reads the next message or piece of one, as read does, and says in `*flags` (may be NULL) whether it is binary, whether
    more of it follows, or that the WebSocket has closed. */
static inline ssize_t ossys_websocket_recv(int fd, void *buf, size_t len, int *flags) {
  return (ssize_t)syscall(OSSYS_SYS_WEBSOCKET, OSSYS_WEBSOCKET_RECV, fd, buf, len, flags);
}
/** Sends a message (or a piece of one, with OSSYS_WEBSOCKET_MORE), binary with OSSYS_WEBSOCKET_BINARY, text otherwise. */
static inline ssize_t ossys_websocket_send(int fd, const void *buf, size_t len, int flags) {
  return (ssize_t)syscall(OSSYS_SYS_WEBSOCKET, OSSYS_WEBSOCKET_SEND, fd, buf, len, flags);
}
/** Starts the closing handshake with a code (1000, or 3000 to 4999) and a reason (at most 123 bytes; NULL: none). Reading
    then gives what still comes before the close, then 0. */
static inline int ossys_websocket_close(int fd, int code, const char *reason) {
  return (int)syscall(OSSYS_SYS_WEBSOCKET, OSSYS_WEBSOCKET_CLOSE, fd, code, reason);
}
#endif
