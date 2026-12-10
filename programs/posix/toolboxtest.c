// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c packages/c/templates.c packages/c/toolbox.c
/* The Toolbox in C (packages/c/toolbox.c): loads the Res file named (its window "main" is made
   at once, being "auto"), shows the menu "menu", marks "main" modified, asks the DCS "dcs" about it with a message and
   a reason, and says each named event until "ok-pressed". */
#include <stdio.h>
#include <string.h>
#include <ossys/toolbox.h>

int main(int argc, char **argv) {
  ossys_toolbox *tb = ossys_toolbox_load(argc > 1 ? argv[1] : "Res");
  if (!tb) { printf("load: %s\n", ossys_templates_error()); return 1; }
  printf("loaded %s %s\n", ossys_toolbox_app(tb), ossys_toolbox_class(tb, "info"));
  ossys_toolbox_entry(tb, "menu", "go", "ticked", "on");
  ossys_toolbox_show_menu(tb, "menu", 0);
  /* Unsaved work: the window's title gets its star. */
  ossys_toolbox_set_modified(tb, ossys_template_handle(ossys_toolbox_window(tb, "main")), true, NULL);
  ossys_toolbox_ask(tb, "dcs", ossys_template_id(ossys_toolbox_window(tb, "main")), "Lose it?", "new");
  fflush(stdout);
  for (;;) {
    ossys_toolbox_event_t e;
    ossys_toolbox_poll(tb, -1, &e);
    if (!*e.name) continue;
    printf("%s %s %s\n", e.name, e.component, e.value);
    fflush(stdout);
    if (!strcmp(e.name, "ok-pressed")) { printf("host=%s\n", ossys_template_get(e.window, "host")); break; }
  }
  ossys_toolbox_free(tb);
  return 0;
}
