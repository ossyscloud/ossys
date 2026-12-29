// Starts a command for Angus, confined (ADR 0171): /usr/libexec/angus-command <folder> <command>.
//
// The section below names the personality /usr/lib/personalities/angus-command.json, whose manifest says `always`: whoever
// starts this program, by whatever route and whatever the user has chosen, the kernel holds it, the shell it becomes and
// all they start to that reach, with what the starter lends besides. It is looked at once more here: if the system's
// applications can be seen, it is not held, and nothing is run. The first byte written says which: "+", the
// command's own output follows; "-", nothing was run, and why.
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__asm__(".section .custom_section.ossys.confine,\"\",@\n\t.ascii \"angus-command\"\n\t.text\n");

static int no(const char *why) {
  dprintf(1, "-%s", why);
  return 126;
}

int main(int argc, char **argv) {
  struct stat st;
  if (argc != 3) return no("it was started wrongly");
  if (stat("/apps", &st) == 0 || errno != ENOENT || access("/home/!Boot", F_OK) == 0 || errno != ENOENT) return no("it is not confined");
  if (dup2(1, 2) < 0) return no(strerror(errno)); // (Both are read as one: a kernel handle is given away once, so the starter cannot.)
  if (chdir(argv[1]) != 0) return no(strerror(errno));
  if (write(1, "+", 1) != 1) return 126;
  execl("/bin/bash", "bash", "--noprofile", "--norc", "-c", argv[2], (char *)NULL);
  dprintf(1, "%s", strerror(errno));
  return 127;
}
