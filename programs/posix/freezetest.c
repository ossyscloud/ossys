// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c
/* Route b and the wait-path build: a desktop program waiting in the Wimp's poll is frozen there and
   carries on after a thaw; built twice, with freezetest.freeze (its waits in the poll) as its list, and with
   freezetest-short.freeze, which leaves out the poll's path, so that its freeze is refused. It puts an icon on the bar
   and says "click <n> <icon>" for each click on it (a count kept in its memory). A menu click makes it sleep a second
   in a function of its own first, a wait its list does not name. Ends at "quit" (a third button). */
#include <stdio.h>
#include <unistd.h>
#include "ossys/wimp.h"

__attribute__((noinline)) static void stall(void) {
  puts("stalling");
  fflush(stdout);
  sleep(1);
}

int main(void) {
  ossys_handle wimp = ossys_wimp(), icon;
  if (ossys_desktop_wimp_create_icon(wimp, "Freeze", "!edit", OSSYS_DESKTOP_BAR_SIDE_RIGHT, &icon, NULL) != 0) { fprintf(stderr, "no icon: %s\n", ossys_error()); return 1; }
  uint32_t id = 0;
  ossys_desktop_icon_id(icon, &id);
  printf("ready %u\n", id);
  fflush(stdout);
  for (int clicks = 0;;) {
    ossys_desktop_event_t e;
    ossys_wimp_poll(-1, &e);
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_ICON_CLICK) continue;
    if (e.button == 2) { stall(); continue; }
    if (e.button > 2) break;
    printf("click %d %u\n", ++clicks, e.target);
    fflush(stdout);
  }
  return 0;
}
