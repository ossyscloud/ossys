// build: -Ipackages/c/include packages/c/ossys.c
/* notify-send: a notification on the desktop, as the command of that name (libnotify's) gives one on a Linux desktop.

   notify-send [-u low|normal|critical] [-t ms] [-i icon] [-a name] [-c category] [-e] SUMMARY [BODY]

   The summary and body are plain text: the desktop shows them as text, never as markup (libnotify's servers read
   a little HTML in the body; here tags are shown as typed). -t is how long it is shown, in milliseconds (0, or no
   -t: as the desktop decides; a critical one then stays until it is clicked). -i, -a, -c, -e and -h are taken and
   ignored, so that scripts written for Linux run unchanged. The desktop shows it in a small box in a corner, or as
   the browser's notification while OSSys's tab is hidden, if the user allowed that in Configure (desktop 0.36,
   ossys:desktop/wimp's notify). Exit status 0 when shown, 1 when there is no desktop, 2 for a wrong call. */
#include <getopt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ossys/abi.h>

static int usage(void) {
  fprintf(stderr, "Usage: notify-send [-u low|normal|critical] [-t ms] [-i icon] SUMMARY [BODY]\n");
  return 2;
}

int main(int argc, char **argv) {
  static const struct option longs[] = {
    { "urgency", required_argument, NULL, 'u' }, { "expire-time", required_argument, NULL, 't' },
    { "icon", required_argument, NULL, 'i' }, { "app-name", required_argument, NULL, 'a' },
    { "category", required_argument, NULL, 'c' }, { "hint", required_argument, NULL, 'h' },
    { "transient", no_argument, NULL, 'e' }, { "help", no_argument, NULL, '?' }, { 0 },
  };
  int urgency = 1, c;
  long timeout = 0;
  while ((c = getopt_long(argc, argv, "u:t:i:a:c:h:e", longs, NULL)) != -1) {
    if (c == 'u') {
      if (!strcmp(optarg, "low")) urgency = 0;
      else if (!strcmp(optarg, "normal")) urgency = 1;
      else if (!strcmp(optarg, "critical")) urgency = 2;
      else { fprintf(stderr, "notify-send: unknown urgency '%s' (low, normal or critical)\n", optarg); return 2; }
    } else if (c == 't') {
      char *end;
      timeout = strtol(optarg, &end, 10);
      if (*end || timeout < -1) { fprintf(stderr, "notify-send: -t takes milliseconds\n"); return 2; }
      if (timeout < 0) timeout = 0;
    } else if (c != 'i' && c != 'a' && c != 'c' && c != 'h' && c != 'e') return usage();
  }
  if (optind >= argc || argc - optind > 2) return usage();
  ossys_handle wimp;
  const char *display = "";
  /* (The Wimp is there without a screen under ?shell and in the ossys command: system.display says whether one is.) */
  if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0 || ossys_desktop_wimp_get_option(wimp, "system.display", &display) != 0 || !display || strcmp(display, "on")) {
    fprintf(stderr, "notify-send: there is no desktop to show it on\n");
    return 1;
  }
  int r = ossys_desktop_wimp_notify(wimp, argv[optind], optind + 1 < argc ? argv[optind + 1] : "", (uint8_t)urgency, (uint32_t)timeout);
  ossys_release();
  return r == 0 ? 0 : 1;
}
