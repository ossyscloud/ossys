#include "probe.h"
#include <termios.h>
#include <sys/ioctl.h>
#include <poll.h>
#include <pty.h>
#include <stdlib.h>

static int bg_read(void) { /* a background process group reading its terminal gets SIGTTIN (stops) */
  setpgid(0, 0); char b[4]; read(0, b, 1); return 0; }
static int drain_sig;

int main(void) {
  AREA("term"); int r; struct termios t, t2;
  PROBE("isatty-stdin", isatty(0), "errno %d", errno);
  PROBE("isatty-devnull-no", !isatty(open("/dev/null", O_RDONLY)) && errno == ENOTTY, "errno %d", errno);
  { int pp[2]; pipe(pp); PROBE("isatty-pipe-no", !isatty(pp[0]) && errno == ENOTTY, "errno %d", errno); }
  { int fd = open("/etc/passwd", O_RDONLY); PROBE("isatty-file-no", !isatty(fd) && errno == ENOTTY, "errno %d", errno); }
  r = tcgetattr(0, &t); PROBE("tcgetattr", r == 0, "r %d errno %d", r, errno);
  NOTE("termios-initial", "iflag %x oflag %x cflag %x lflag %x VMIN %d VTIME %d ispeed %u", t.c_iflag, t.c_oflag, t.c_cflag, t.c_lflag, t.c_cc[VMIN], t.c_cc[VTIME], cfgetispeed(&t));
  PROBE("default-ICANON-ECHO-ISIG", (t.c_lflag & (ICANON | ECHO | ISIG)) == (ICANON | ECHO | ISIG), "lflag %x", t.c_lflag);
  PROBE("default-OPOST-ONLCR", (t.c_oflag & (OPOST | ONLCR)) == (OPOST | ONLCR), "oflag %x", t.c_oflag);
  PROBE("default-cc-VINTR-VEOF-VERASE", t.c_cc[VINTR] == 3 && t.c_cc[VEOF] == 4 && (t.c_cc[VERASE] == 127 || t.c_cc[VERASE] == 8), "VINTR %d VEOF %d VERASE %d", t.c_cc[VINTR], t.c_cc[VEOF], t.c_cc[VERASE]);
  PROBE("default-cc-VSUSP-VQUIT-VKILL", t.c_cc[VSUSP] == 26 && t.c_cc[VQUIT] == 28 && t.c_cc[VKILL] == 21, "VSUSP %d VQUIT %d VKILL %d", t.c_cc[VSUSP], t.c_cc[VQUIT], t.c_cc[VKILL]);
  /* round trips: every flag we set is what we read back */
  t2 = t; t2.c_lflag &= ~(ICANON | ECHO); t2.c_cc[VMIN] = 3; t2.c_cc[VTIME] = 7; r = tcsetattr(0, TCSANOW, &t2); struct termios t3; tcgetattr(0, &t3);
  PROBE("tcsetattr-roundtrip-lflag", r == 0 && !(t3.c_lflag & (ICANON | ECHO)), "r %d lflag %x", r, t3.c_lflag);
  PROBE("tcsetattr-roundtrip-VMIN-VTIME", t3.c_cc[VMIN] == 3 && t3.c_cc[VTIME] == 7, "VMIN %d VTIME %d", t3.c_cc[VMIN], t3.c_cc[VTIME]);
  t2 = t; t2.c_iflag &= ~(IXON | ICRNL | INLCR); t2.c_oflag &= ~OPOST; t2.c_cflag = (t.c_cflag & ~CSIZE) | CS8; tcsetattr(0, TCSAFLUSH, &t2); tcgetattr(0, &t3);
  PROBE("roundtrip-iflag-oflag", !(t3.c_iflag & (IXON | ICRNL)) && !(t3.c_oflag & OPOST), "iflag %x oflag %x", t3.c_iflag, t3.c_oflag);
  t2 = t; cfsetospeed(&t2, B9600); cfsetispeed(&t2, B9600); tcsetattr(0, TCSANOW, &t2); tcgetattr(0, &t3);
  PROBE("baud-roundtrip", cfgetospeed(&t3) == B9600, "ospeed %u (always B38400 reported)", cfgetospeed(&t3));
  tcsetattr(0, TCSANOW, &t);
  r = tcsetattr(open("/dev/null", O_RDWR), TCSANOW, &t); PROBE("tcsetattr-non-tty-ENOTTY", r < 0 && errno == ENOTTY, "r %d errno %d", r, errno);
  /* window size */
  struct winsize ws; r = ioctl(0, TIOCGWINSZ, &ws); PROBE("TIOCGWINSZ", r == 0 && ws.ws_row > 0 && ws.ws_col > 0, "r %d %dx%d", r, ws.ws_col, ws.ws_row);
  struct winsize w2 = {30, 100, 0, 0}; r = ioctl(0, TIOCSWINSZ, &w2); struct winsize w3; ioctl(0, TIOCGWINSZ, &w3); PROBE("TIOCSWINSZ-roundtrip", r == 0 && w3.ws_row == 30 && w3.ws_col == 100, "r %d got %dx%d", r, w3.ws_col, w3.ws_row); ioctl(0, TIOCSWINSZ, &ws);
  /* process groups and sessions */
  pid_t fg = tcgetpgrp(0); PROBE("tcgetpgrp", fg > 0, "fg %d errno %d", fg, errno); NOTE("pgrp-ids", "fg %d pgrp %d sid %d pid %d", fg, getpgrp(), getsid(0), getpid());
  PROBE("tcgetsid", tcgetsid(0) > 0, "sid %d errno %d", tcgetsid(0), errno);
  PROBE("we-are-in-the-foreground", fg == getpgrp(), "fg %d pgrp %d", fg, getpgrp());
  r = tcsetpgrp(0, fg); PROBE("tcsetpgrp-same", r == 0, "r %d errno %d", r, errno);
  r = ioctl(0, TIOCSCTTY, 0); NOTE("TIOCSCTTY", "r %d errno %d", r, errno);
  /* (in a child: giving up the controlling terminal makes /dev/tty ENXIO afterwards, as on Linux) */
  { int pp[2]; pipe(pp); pid_t p = fork(); if (p == 0) { int r2 = ioctl(0, TIOCNOTTY); int e = errno; int t = open("/dev/tty", O_RDWR); int v[3] = {r2, e, t < 0 ? errno : 0}; write(pp[1], v, sizeof v); _exit(0); }
    int v[3] = {0, 0, 0}; read(pp[0], v, sizeof v); waitpid(p, 0, 0); NOTE("TIOCNOTTY", "r %d errno %d (then /dev/tty: errno %d)", v[0], v[1], v[2]); }
  int n = -1; r = ioctl(0, FIONREAD, &n); PROBE("FIONREAD-tty", r == 0 && n >= 0, "r %d errno %d", r, errno);
  r = tcflush(0, TCIFLUSH); PROBE("tcflush", r == 0, "r %d errno %d", r, errno);
  r = tcdrain(1); PROBE("tcdrain", r == 0, "r %d errno %d", r, errno);
  r = tcsendbreak(1, 0); NOTE("tcsendbreak", "r %d errno %d", r, errno);
  r = tcflow(1, TCOON); NOTE("tcflow", "r %d errno %d", r, errno);
  r = ioctl(0, TIOCOUTQ, &n); NOTE("TIOCOUTQ", "r %d errno %d", r, errno);
  r = ioctl(0, FIOCLEX); PROBE("FIOCLEX", r == 0 && (fcntl(0, F_GETFD) & FD_CLOEXEC), "r %d errno %d", r, errno); ioctl(0, FIONCLEX); fcntl(0, F_SETFD, 0);
  { char nm[64]; r = ttyname_r(0, nm, sizeof nm); PROBE("ttyname", r == 0, "r %d (%s)", r, nm); NOTE("ttyname-is", "%s", r == 0 ? nm : "(none)"); char cid[L_ctermid]; NOTE("ctermid", "%s", ctermid(cid)); }
  { int fd = open("/dev/tty", O_RDWR); PROBE("open-dev-tty", fd >= 0, "errno %d", errno); if (fd >= 0) { PROBE("dev-tty-isatty", isatty(fd), "errno %d", errno); close(fd); } }
  { int m = open("/dev/ptmx", O_RDWR); PROBE("open-dev-ptmx", m >= 0, "errno %d", errno); if (m >= 0) close(m); int mm, ss; r = openpty(&mm, &ss, 0, 0, 0); PROBE("openpty", r == 0, "r %d errno %d", r, errno); }
  /* a background process group reading the terminal */
  { pid_t p = fork(); if (p == 0) { setpgid(0, 0); char b[4]; read(0, b, 1); _exit(0); } usleep(300000); int st; pid_t w = waitpid(p, &st, WUNTRACED | WNOHANG);
    PROBE("background-read-SIGTTIN-stops", w == p && WIFSTOPPED(st) && WSTOPSIG(st) == SIGTTIN, "w %d st %x (a background group may read the terminal freely here)", w, w == p ? st : 0);
    kill(p, SIGKILL); waitpid(p, &st, 0); }
  { struct termios tt; tcgetattr(0, &tt); struct termios tn = tt; tn.c_lflag |= TOSTOP; tcsetattr(0, TCSANOW, &tn);
    pid_t p = fork(); if (p == 0) { setpgid(0, 0); signal(SIGTTOU, SIG_DFL); write(1, "", 0); int r2 = write(1, "bg\n", 3); _exit(r2 == 3 ? 0 : 1); } usleep(300000); int st; pid_t w = waitpid(p, &st, WUNTRACED | WNOHANG);
    PROBE("background-write-TOSTOP-SIGTTOU", w == p && WIFSTOPPED(st) && WSTOPSIG(st) == SIGTTOU, "w %d st %x", w, w == p ? st : 0); kill(p, SIGKILL); waitpid(p, &st, 0); tcsetattr(0, TCSANOW, &tt); }
  /* canonical input: what the console does with typed text can only be tried with a typist (see packages/personalities/test) */
  { struct pollfd pf = {0, POLLIN, 0}; r = poll(&pf, 1, 50); PROBE("poll-tty-no-input-times-out", r == 0, "r %d rev %x", r, pf.revents); }
  { signal(SIGWINCH, SIG_IGN); NOTE("SIGWINCH", "ignored by handler install only: whether the console raises it on a resize is tried in the browser"); }
  return 0;
}
