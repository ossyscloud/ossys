// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c
/* Route b and the wait-path build: a desktop program waiting in the Wimp's poll is frozen there and
   carries on after a thaw; built twice, with freezetest.freeze (its waits in the poll) as its list, and with
   freezetest-short.freeze, which leaves out the poll's path, so that its freeze is refused. It puts an icon on the bar
   and says "click <n> <icon>" for each click on it (a count kept in its memory). A menu click makes it sleep a second
   in a function of its own first, a wait its list does not name. Ends at "quit" (a third button).

   Run as an application's !RunImage, `.../!<Name>/!RunImage` (for Suspend's question in tests/e2e/desktop.spec.ts;
   told so by its name, which a session's resume starts it again by), it has instead a form called <Name>,
   with a field and a button Stall, that asks before closing and prints nothing (so it has no console). Stall makes
   /tmp/stall-<Name> and waits for its events in a function of its own, a wait its list does not name, until the file
   is removed: a freeze is refused for as long as the test wants. Asked to quit, it asks whether to discard its text. */
#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include "ossys/wimp.h"

static char stall_file[256];
static ossys_handle form, box;
static uint32_t form_id, box_id;

static void handle(const ossys_desktop_event_t *e) {
  if (e->kind == OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON && e->target == form_id && !strcmp(e->text, "stall")) {
    FILE *f = fopen(stall_file, "w");
    if (f) fclose(f);
  } else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_QUIT_REQUEST && !box) {
    static const char *buttons[] = { "Cancel", "Discard" };
    if (ossys_desktop_wimp_create_box(ossys_wimp(), "Quit", "Discard the text typed here?", (ossys_string_option_t){ false, NULL }, (ossys_string_list_t){ buttons, 2 }, &box, NULL) == 0) ossys_desktop_window_id(box, &box_id);
    else ossys_desktop_wimp_answer_quit(ossys_wimp(), true);
  } else if ((e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE || e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) && box && e->target == box_id) {
    ossys_desktop_wimp_answer_quit(ossys_wimp(), e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && e->index == 1);
    ossys_drop(box);
    box = 0;
  }
}

__attribute__((noinline)) static void stalled(void) {
  while (access(stall_file, F_OK) == 0) {
    ossys_desktop_event_t e;
    ossys_wimp_poll(200, &e);
    handle(&e);
  }
}

__attribute__((noinline)) static void stall(void) {
  puts("stalling");
  fflush(stdout);
  sleep(1);
}

int main(void) {
  ossys_handle wimp = ossys_wimp(), icon;
  char name[128] = "";
  const char *me = program_invocation_name, *leaf = strrchr(me, '/');
  if (leaf && !strcmp(leaf, "/!RunImage")) {
    const char *app = leaf;
    while (app > me && app[-1] != '/') app--;
    if (*app == '!') snprintf(name, sizeof name, "%.*s", (int)(leaf - app - 1), app + 1);
  }
  if (*name) {
    static const char *none[1];
    ossys_desktop_control_t c[] = {
      { OSSYS_DESKTOP_CONTROL_KIND_FIELD, "text", "Text", "", { none, 0 } },
      { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "stall", "Stall", "", { none, 0 } },
    };
    snprintf(stall_file, sizeof stall_file, "/tmp/stall-%s", name);
    if (ossys_desktop_wimp_create_form(wimp, name, (ossys_desktop_control_list_t){ c, 2 }, &form, NULL) != 0) return 1;
    ossys_desktop_window_id(form, &form_id);
    ossys_desktop_window_set_ask_close(form, true);
    /* (Its own waits are here in main, which its list names; a stall's are in stalled, which it does not.) */
    for (;;) {
      ossys_desktop_event_t e;
      ossys_wimp_poll(-1, &e);
      handle(&e);
      if (access(stall_file, F_OK) == 0) stalled();
    }
  }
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
