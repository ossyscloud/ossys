/* filer: tells the Filer, which is the desktop, what an application has for it.

       filer sprites <directory>           add the directory's sprites to the desktop's
       filer type <ext> <program> [args]   run files of that type with the program
       filer untype <ext>                  forget a type's run action
       filer types                         list the run actions
       filer section <name> <file>         give Configure a section
       filer unsection <name>              take it away
       filer sections                      list Configure's sections from applications
       filer service <manifest>            declare a service                    (a trusted !Boot only)
       filer grant <interface>             grant the application an interface   (a trusted !Boot only)
       filer open <directory>              show the directory in a viewer
       filer backdrop [<picture> [--scaled|--tiled|--centred] | --texture <name> | --none]
                                           the desktop's background: say what it is, or set it
       filer pin <path> [<x> <y>]          pin it on the pinboard     filer unpin <path>     filer pins
       filer profile list | use <profile> | new <name> | copy <profile> <name> | rename <profile> <name> | delete <profile>

   An application's !Boot is a shell script of these. The command itself does nothing but pass
   its words to the running Filer, over the local socket "@ossys-filer" (an abstract name), as
   one line: "<token>\t<verb>\t<argument>...\n". The Filer answers "ok" or "error <why>" on a
   line, then whatever the command prints, and closes. The token is FILER_TOKEN from the
   environment, which the Filer gives a !Boot it runs as a script for an application in /apps:
   that is how it knows whose the trusted commands are. Typed at a shell there is none, and
   those two are refused. A path given to backdrop, pin or unpin is made whole here, from the
   directory this command runs in, as the Filer has no such directory. */
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <limits.h>
#include <sys/un.h>
#include <unistd.h>

#define SOCKET "ossys-filer"

int main(int argc, char **argv) {
  struct sockaddr_un name = { .sun_family = AF_UNIX };
  const char *token = getenv("FILER_TOKEN");
  char line[4096], reply[4096];
  size_t len;
  if (argc < 2) { fputs("Syntax: filer <command> [arguments]   (filer --help lists them)\n", stderr); return 2; }
  len = (size_t)snprintf(line, sizeof line, "%s", token && *token ? token : "-");
  char here[PATH_MAX];
  bool paths = argc > 2 && (!strcmp(argv[1], "backdrop") || !strcmp(argv[1], "pin") || !strcmp(argv[1], "unpin"));
  for (int i = 1; i < argc; i++) {
    /* (The path is the first word after the verb that is not an option, nor the name after --texture.) */
    if (paths && i >= 2 && *argv[i] != '-' && strcmp(argv[i - 1], "--texture")) {
      paths = false;
      if (*argv[i] != '/' && getcwd(here, sizeof here)) {
        static char whole[PATH_MAX * 2];
        snprintf(whole, sizeof whole, "%s/%s", strcmp(here, "/") ? here : "", argv[i]);
        argv[i] = whole;
      }
    }
    if (strpbrk(argv[i], "\t\n")) { fputs("filer: an argument may not hold a tab or a new line\n", stderr); return 2; }
    if (len + strlen(argv[i]) + 3 > sizeof line) { fputs("filer: too long\n", stderr); return 2; }
    len += (size_t)sprintf(line + len, "\t%s", argv[i]);
  }
  line[len++] = '\n';
  memcpy(name.sun_path + 1, SOCKET, strlen(SOCKET));
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0 || connect(fd, (struct sockaddr *)&name, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(SOCKET))) != 0) {
    fputs("filer: the Filer is not running (it is the desktop: there is none under ?shell or ?safe)\n", stderr);
    return 1;
  }
  for (size_t sent = 0; sent < len;) {
    ssize_t w = write(fd, line + sent, len - sent);
    if (w <= 0) { fputs("filer: the Filer did not listen\n", stderr); return 1; }
    sent += (size_t)w;
  }
  /* The first line says how it went; the rest is the command's own. */
  size_t have = 0;
  char *end = NULL;
  while (!end && have < sizeof reply - 1) {
    ssize_t got = read(fd, reply + have, sizeof reply - 1 - have);
    if (got <= 0) break;
    have += (size_t)got;
    reply[have] = 0;
    end = strchr(reply, '\n');
  }
  if (!end) { fputs("filer: the Filer did not answer\n", stderr); return 1; }
  *end++ = 0;
  if (strcmp(reply, "ok")) { fprintf(stderr, "filer: %s\n", strncmp(reply, "error ", 6) ? reply : reply + 6); return 1; }
  fwrite(end, 1, have - (size_t)(end - reply), stdout);
  for (ssize_t got; (got = read(fd, reply, sizeof reply)) > 0;) fwrite(reply, 1, (size_t)got, stdout);
  return 0;
}
