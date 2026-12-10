// build: -Ipackages/c/include packages/c/ossys.c
/* xdg-open: opens an address in the browser OSSys runs in, as the command of that name does on a Linux desktop, for
   programs that hand their links to it (Claws Mail's links and its OAuth2 sign-in page, GLib's g_app_info and the
   like).

   xdg-open URL | DIRECTORY

   An http: or https: address goes to a new tab of the host browser (the Wimp's open-url): the tab opens straight
   away only just after the user acted on this program's windows, which a program run by another seldom has, so the
   desktop usually asks first, showing the address. An irc: or ircs: address is handed to HexChat
   (/apps/Internet/!HexChat), which connects to it. A directory is shown by the Filer (`filer open`). Anything else
   is refused, saying so: files are opened by the Filer's run actions (a double-click), and mailto: and other
   schemes have no handler here. Exit status 0 when handed on, 1 when refused or failed, 2 for a wrong call. */
#define _GNU_SOURCE
#include <ossys/wimp.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

static int web(const char *s) { return !strncasecmp(s, "http://", 7) || !strncasecmp(s, "https://", 8); }
static int irc(const char *s) { return !strncasecmp(s, "irc://", 6) || !strncasecmp(s, "ircs://", 7); }
#define HEXCHAT "/apps/Internet/!HexChat/!Run"

int main(int argc, char **argv) {
  if (argc != 2 || !strcmp(argv[1], "--help")) {
    fprintf(stderr, "usage: xdg-open URL|DIRECTORY\n  opens an http: or https: address in a tab of the browser OSSys runs in, an irc: or ircs:\n  address in HexChat, or a directory in the Filer\n");
    return argc == 2 ? 0 : 2;
  }
  const char *what = argv[1];
  if (!strcmp(what, "--version")) { puts("xdg-open (OSSys) 1.0"); return 0; }
  if (web(what)) {
    ossys_handle wimp;
    if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) { fprintf(stderr, "xdg-open: no desktop (%s)\n", ossys_error()); return 1; }
    ossys_desktop_error_t error;
    int r = ossys_desktop_wimp_open_url(wimp, what, &error);
    if (r != 0) { fprintf(stderr, "xdg-open: the desktop would not open %s (%s)\n", what, r < 0 ? ossys_error() : "refused"); return 1; }
    return 0;
  }
  if (irc(what)) {
    execl(HEXCHAT, HEXCHAT, what, (char *)NULL);
    perror("xdg-open: " HEXCHAT);
    return 1;
  }
  const char *path = !strncmp(what, "file://", 7) ? what + 7 : what;
  struct stat st;
  if (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) {
    execl("/bin/filer", "filer", "open", path, (char *)NULL);
    perror("xdg-open: /bin/filer");
    return 1;
  }
  fprintf(stderr, "xdg-open: only http:, https:, irc: and ircs: addresses and directories can be opened here: %s\n", what);
  return 1;
}
