/* supervisor: runs the Supervisor's "*" prompt from a shell. `exit` at that prompt returns
   here, and so to whatever ran this.

   The prompt itself belongs to the Supervisor module; this program only asks for it, with
   one call on the interface ossys:system/supervisor. */
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

__attribute__((import_module("ossys"), import_name("call")))
int __ossys_call(unsigned method, unsigned handle, const void *args, unsigned len);
__attribute__((import_module("ossys"), import_name("reply_size")))
unsigned __ossys_reply_size(void);
__attribute__((import_module("ossys"), import_name("reply_read")))
void __ossys_reply_read(void *out);
__attribute__((import_module("ossys"), import_name("fd_handle")))
int __ossys_fd_handle(int fd);

#define IFACE "ossys:system/supervisor@1.1.0"
/* The kernel core is handle 0, and its methods have fixed numbers. */
enum { CORE = 0, CORE_LOOKUP = 1, CORE_BIND = 2 };

/* On the wire a string is its length (32 bits, little-endian) and then its bytes. */
static unsigned put_string(unsigned char *at, const char *s) {
  unsigned n = (unsigned)strlen(s);
  memcpy(at, &n, 4);
  memcpy(at + 4, s, n);
  return 4 + n;
}

/* Makes a call whose reply is result<u32, error>. Returns 0 and the number, or -1. */
static int call_u32(unsigned method, const unsigned char *args, unsigned len, unsigned *out) {
  unsigned char reply[64];
  if (__ossys_call(method, CORE, args, len) != 0) return -1;
  if (__ossys_reply_size() != 5) return -1;
  __ossys_reply_read(reply);
  if (reply[0] != 0) return -1;
  memcpy(out, reply + 1, 4);
  return 0;
}

int main(void) {
  unsigned char args[128];
  unsigned service, run, len;

  if (!isatty(0) || !isatty(1)) {
    fputs("supervisor: needs the terminal for input and output\n", stderr);
    return 2;
  }
  if (call_u32(CORE_LOOKUP, args, put_string(args, IFACE), &service) != 0) {
    fputs("supervisor: the Supervisor module is not loaded\n", stderr);
    return 1;
  }
  len = put_string(args, IFACE);
  len += put_string(args + len, "run");
  if (call_u32(CORE_BIND, args, len, &run) != 0) {
    fputs("supervisor: this Supervisor module cannot run a prompt\n", stderr);
    return 1;
  }
  /* The keyboard's signals are for the programs run from the prompt, not for this one. */
  signal(SIGINT, SIG_IGN);
  signal(SIGQUIT, SIG_IGN);
  signal(SIGTSTP, SIG_IGN);
  /* The prompt runs on this program's own terminal: the handle behind standard input. */
  unsigned terminal = (unsigned)__ossys_fd_handle(0);
  memcpy(args, &terminal, 4);
  if (__ossys_call(run, service, args, 4) != 0) {
    fputs("supervisor: the Supervisor stopped\n", stderr);
    return 1;
  }
  return 0;
}
