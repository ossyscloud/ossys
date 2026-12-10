// build: -Ipackages/c/include
/* wstest: a WebSocket as a file descriptor (ossys/websocket.h), beside a pipe.

   wstest <ws://host:port of an echoing WebSocket server> <port where nothing listens>

   The server echoes each message as it came (text or binary), and at /close?code=N&reason=R closes at once. */
#include <ossys/websocket.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

/* The next whole message (its pieces joined), with its flags. */
static ssize_t message(int ws, char *buf, size_t room, int *flags) {
  size_t got = 0;
  for (;;) {
    int f;
    ssize_t n = ossys_websocket_recv(ws, buf + got, room - got, &f);
    if (n < 0) return n;
    got += (size_t)n;
    *flags = f;
    if (!(f & OSSYS_WEBSOCKET_MORE)) return (ssize_t)got;
  }
}

int main(int argc, char **argv) {
  if (argc != 3) { fprintf(stderr, "usage: wstest ws://host:port closed-port\n"); return 2; }
  signal(SIGPIPE, SIG_IGN);
  char url[256], buf[4096];
  snprintf(url, sizeof url, "%s/echo", argv[1]);
  int ws = ossys_websocket_open(url, "chat,other", NULL, 5000, 0);
  CHECK("ossys_websocket_open", ws >= 0);
  if (ws < 0) return 1;
  struct stat st;
  CHECK("fstat says a socket", fstat(ws, &st) == 0 && S_ISSOCK(st.st_mode));
  int type = 0;
  socklen_t len = sizeof type;
  CHECK("SO_TYPE is SOCK_SEQPACKET", getsockopt(ws, SOL_SOCKET, SO_TYPE, &type, &len) == 0 && type == SOCK_SEQPACKET);

  int p[2];
  CHECK("pipe", pipe(p) == 0);
  struct pollfd fds[2] = { { p[0], POLLIN, 0 }, { ws, POLLIN, 0 } };
  CHECK("poll: nothing yet", poll(fds, 2, 100) == 0);
  struct pollfd out = { ws, POLLOUT, 0 };
  CHECK("poll: writable", poll(&out, 1, 0) == 1 && out.revents == POLLOUT);

  // A text message by write, read back in two parts: the first piece, then the rest with MSG_EOR.
  CHECK("write sends a message", write(ws, "hello", 5) == 5);
  CHECK("poll: the WebSocket is readable, the pipe not", poll(fds, 2, 5000) == 1 && fds[1].revents == POLLIN && fds[0].revents == 0);
  int flags = 0;
  ssize_t n = ossys_websocket_recv(ws, buf, 3, &flags);
  CHECK("a piece of a text message", n == 3 && memcmp(buf, "hel", 3) == 0 && flags == OSSYS_WEBSOCKET_MORE);
  struct iovec iov = { buf, sizeof buf };
  struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1 };
  n = recvmsg(ws, &msg, 0);
  CHECK("recvmsg: the rest, with MSG_EOR", n == 2 && memcmp(buf, "lo", 2) == 0 && (msg.msg_flags & MSG_EOR));

  // The pipe alone.
  CHECK("write to the pipe", write(p[1], "p", 1) == 1);
  CHECK("poll: the pipe is readable, the WebSocket not", poll(fds, 2, 5000) == 1 && fds[0].revents == POLLIN && fds[1].revents == 0);
  CHECK("read the pipe", read(p[0], buf, 1) == 1);

  // Binary, and a message sent in two pieces (MSG_MORE).
  CHECK("send a binary message", ossys_websocket_send(ws, "\x00\x01\x02\xff", 4, OSSYS_WEBSOCKET_BINARY) == 4);
  n = message(ws, buf, sizeof buf, &flags);
  CHECK("it comes back binary", n == 4 && memcmp(buf, "\x00\x01\x02\xff", 4) == 0 && flags == OSSYS_WEBSOCKET_BINARY);
  CHECK("send with MSG_MORE", send(ws, "ab", 2, MSG_MORE) == 2 && send(ws, "cd", 2, 0) == 2);
  n = message(ws, buf, sizeof buf, &flags);
  CHECK("one message of both pieces", n == 4 && memcmp(buf, "abcd", 4) == 0 && flags == 0);

  // select and epoll see it beside the pipe.
  CHECK("write again", write(ws, "sel", 3) == 3);
  fd_set r;
  FD_ZERO(&r);
  FD_SET(p[0], &r);
  FD_SET(ws, &r);
  struct timeval tv = { 5, 0 };
  CHECK("select: the WebSocket", select((ws > p[0] ? ws : p[0]) + 1, &r, NULL, NULL, &tv) == 1 && FD_ISSET(ws, &r) && !FD_ISSET(p[0], &r));
  CHECK("read the message", read(ws, buf, sizeof buf) == 3);
  int ep = epoll_create1(EPOLL_CLOEXEC);
  struct epoll_event ev = { .events = EPOLLIN, .data.u32 = 1 };
  CHECK("epoll_ctl the pipe", epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &ev) == 0);
  ev.data.u32 = 2;
  CHECK("epoll_ctl the WebSocket", epoll_ctl(ep, EPOLL_CTL_ADD, ws, &ev) == 0);
  struct epoll_event got[2];
  CHECK("epoll_wait: nothing yet", epoll_wait(ep, got, 2, 100) == 0);
  CHECK("write for epoll", write(ws, "ep", 2) == 2);
  CHECK("epoll_wait: the WebSocket", epoll_wait(ep, got, 2, 5000) == 1 && got[0].data.u32 == 2 && (got[0].events & EPOLLIN));
  CHECK("read it", read(ws, buf, sizeof buf) == 2 && memcmp(buf, "ep", 2) == 0);
  CHECK("write to the pipe for epoll", write(p[1], "q", 1) == 1);
  CHECK("epoll_wait: the pipe", epoll_wait(ep, got, 2, 5000) == 1 && got[0].data.u32 == 1);
  read(p[0], buf, 1);
  close(ep);

  // Non-blocking: nothing to read is EAGAIN.
  CHECK("O_NONBLOCK", fcntl(ws, F_SETFL, fcntl(ws, F_GETFL) | O_NONBLOCK) == 0);
  CHECK("read with nothing there: EAGAIN", read(ws, buf, sizeof buf) < 0 && errno == EAGAIN);
  CHECK("back to blocking", fcntl(ws, F_SETFL, fcntl(ws, F_GETFL) & ~O_NONBLOCK) == 0);

  // A forked child and a dup carry it.
  pid_t child = fork();
  if (child == 0) _exit(write(ws, "from the child", 14) == 14 ? 0 : 1);
  int status = -1;
  CHECK("the child wrote", waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  n = read(ws, buf, sizeof buf);
  CHECK("its message comes back", n == 14 && memcmp(buf, "from the child", 14) == 0);
  int again = dup(ws);
  CHECK("dup, then the first closed", again >= 0 && close(ws) == 0);
  ws = again;
  CHECK("write on the dup", write(ws, "dup", 3) == 3 && read(ws, buf, sizeof buf) == 3);

  // Closing: the server answers, read gives 0 (CLOSED), poll says hung up, a write is EPIPE.
  CHECK("ossys_websocket_close", ossys_websocket_close(ws, 4001, "bye") == 0);
  n = ossys_websocket_recv(ws, buf, sizeof buf, &flags);
  CHECK("then 0, closed", n == 0 && flags == OSSYS_WEBSOCKET_CLOSED);
  struct pollfd hup = { ws, POLLIN, 0 };
  CHECK("poll: hung up", poll(&hup, 1, 0) == 1 && (hup.revents & POLLHUP));
  CHECK("write once closed: EPIPE", write(ws, "x", 1) < 0 && errno == EPIPE);
  CHECK("close", close(ws) == 0);

  // A server that closes, and nobody there.
  snprintf(url, sizeof url, "%s/close?code=4002&reason=gone", argv[1]);
  ws = ossys_websocket_open(url, NULL, NULL, 5000, O_CLOEXEC);
  CHECK("open one the server closes", ws >= 0 && (fcntl(ws, F_GETFD) & FD_CLOEXEC));
  CHECK("read gives 0", read(ws, buf, sizeof buf) == 0);
  close(ws);
  snprintf(url, sizeof url, "ws://127.0.0.1:%s/", argv[2]);
  errno = 0;
  CHECK("nobody there: ECONNREFUSED", ossys_websocket_open(url, NULL, NULL, 5000, 0) < 0 && errno == ECONNREFUSED);
  CHECK("not a WebSocket URL: EINVAL", ossys_websocket_open("http://127.0.0.1/", NULL, NULL, 0, 0) < 0 && errno == EINVAL);
  CHECK("adopting what is not a WebSocket: EBADF", ossys_websocket_adopt(0, 0) < 0 && errno == EBADF);

  printf(failures ? "wstest: %d failed\n" : "wstest: all passed\n", failures);
  return failures != 0;
}
