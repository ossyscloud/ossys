// Starts what reads a PDF, a picture or an office document for Angus, confined (ADR 0185): /usr/libexec/angus-read <program> <argument>...
//
// The section below names the personality /usr/lib/personalities/angus-read.json, whose manifest says `always`: whoever starts this
// program, the kernel holds it and what it becomes to that reach, with the one folder it is lent, read-only. It is looked at once
// more here, as in angus-command.c: if the applications or the user's files can be seen it is not held, and the file is not read. The first
// byte written says which: "+", the program's own output follows; "-", nothing was run, and why.
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__asm__(".section .custom_section.ossys.confine,\"\",@\n\t.ascii \"angus-read\"\n\t.text\n");

static int no(const char *why) {
  dprintf(1, "-%s", why);
  return 126;
}

int main(int argc, char **argv) {
  struct stat st;
  if (argc < 2) return no("it was started wrongly");
  if (stat("/apps", &st) == 0 || errno != ENOENT || access("/home/!Boot", F_OK) == 0 || errno != ENOENT) return no("it is not confined");
  if (access(argv[1], X_OK) != 0) return no(strerror(errno));
  if (write(1, "+", 1) != 1) return 126;
  execv(argv[1], argv + 1);
  return 127;
}
