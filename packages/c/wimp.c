/* The desktop program's layer (ossys/wimp.h). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ossys/wimp.h"

ossys_handle ossys_wimp(void) {
  static ossys_handle wimp;
  if (!wimp && ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) {
    fprintf(stderr, "no desktop (%s)\n", ossys_error());
    exit(1);
  }
  return wimp;
}

void ossys_wimp_poll(int32_t timeout_ms, ossys_desktop_event_t *event) {
  ossys_handle wimp = ossys_wimp();
  ossys_release();
  /* (Made again after a freeze, for what is left of its time: its timeout is the last word of its arguments.) */
  ossys_timed(4);
  /* (Interrupted by a signal, or the call itself failed: nothing happened.) */
  if (ossys_desktop_wimp_poll(wimp, timeout_ms, event, NULL) != 0)
    *event = (ossys_desktop_event_t){ .kind = OSSYS_DESKTOP_EVENT_KIND_NONE, .index = -1, .text = "" };
}

bool ossys_wimp_poll_or(ossys_handle readable, int32_t timeout_ms, ossys_desktop_event_t *event) {
  ossys_handle wimp = ossys_wimp();
  bool ready = false;
  ossys_release();
  *event = (ossys_desktop_event_t){ .kind = OSSYS_DESKTOP_EVENT_KIND_NONE, .index = -1, .text = "" };
  /* The two waits together: whichever answers first is the one read. */
  ossys_together_begin();
  ossys_desktop_wimp_poll(wimp, -1, NULL, NULL);
  ossys_fs_descriptor_wait_readable(readable, -1, NULL, NULL);
  ossys_timed(4);
  int which = ossys_first_send(timeout_ms);
  if (which == 0) {
    if (ossys_desktop_wimp_poll(wimp, -1, event, NULL) != 0) *event = (ossys_desktop_event_t){ .kind = OSSYS_DESKTOP_EVENT_KIND_NONE, .index = -1, .text = "" };
  } else if (which == 1) ready = true;
  ossys_together_end();
  return ready;
}

ossys_desktop_menu_entry_t ossys_menu_entry(const char *text) {
  return (ossys_desktop_menu_entry_t){ .text = text, .parent = -1, .keys = "" };
}

ossys_desktop_row_t ossys_row(const char *label, const char *value, int32_t bar, const char *extra) {
  return (ossys_desktop_row_t){ .label = label, .value = value ? value : "", .bar = bar, .heading = false, .extra = extra ? extra : "" };
}

ossys_desktop_row_t ossys_heading(const char *label, const char *extra) {
  return (ossys_desktop_row_t){ .label = label, .value = "", .bar = -1, .heading = true, .extra = extra ? extra : "" };
}

ossys_handle ossys_choose_file(const char *title, const char *start, const char *types, bool several, bool directory, uint32_t *id) {
  const char *each[16];
  char kept[256];
  uint32_t n = 0;
  snprintf(kept, sizeof kept, "%s", types ? types : "");
  for (char *at = kept, *end; *at && n < 16; at = end) {
    end = at + strcspn(at, ",");
    if (*end) *end++ = 0;
    if (*at) each[n++] = at;
  }
  ossys_desktop_file_choice_options_t options = { title ? title : "", start ? start : "", { each, n }, several, directory };
  ossys_handle choice = 0;
  if (ossys_desktop_wimp_choose_file(ossys_wimp(), options, &choice, NULL) != 0) return 0;
  if (id && ossys_desktop_file_choice_id(choice, id) != 0) *id = 0;
  return choice;
}

bool ossys_angus_answers(void) {
  const char *on = "";
  return ossys_desktop_wimp_get_option(ossys_wimp(), "angus.model", &on) == 0 && !strcmp(on, "on");
}

bool ossys_ask_angus(const char *about, const char *name, const char *data, size_t len) { return ossys_ask_angus_for(about, name, data, len, NULL); }

bool ossys_ask_angus_for(const char *about, const char *name, const char *data, size_t len, const char *reply) {
  const size_t most = 262144;
  bool taken = false;
  if (len > most) {
    /* (Cut between two characters.) */
    len = most;
    while (len > 0 && ((unsigned char)data[len] & 0xC0) == 0x80) len--;
  }
  const ossys_bytes given = { (uint8_t *)data, (uint32_t)len };
  if ((reply ? ossys_desktop_wimp_hand_for_reply(ossys_wimp(), "angus", about, name, given, reply, &taken, NULL) : ossys_desktop_wimp_hand(ossys_wimp(), "angus", about, name, given, &taken, NULL)) != 0) return false;
  if (taken) return true;
  const char *const argv[] = { "/bin/python", "/apps/Utilities/!Angus/!RunImage.py", "--handed", NULL };
  return ossys_start(argv, "/home", true, NULL) == 0;
}
