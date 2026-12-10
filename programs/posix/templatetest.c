// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c packages/c/templates.c
/* Window templates in C (packages/c/templates.c): loads the Templates file named,
   opens its window "main", sets the gadget "host", and says what happens by gadget until "ok". */
#include <stdio.h>
#include <string.h>
#include <ossys/templates.h>

int main(int argc, char **argv) {
  ossys_templates *t = ossys_templates_load(argc > 1 ? argv[1] : "Templates");
  if (!t) { printf("load: %s\n", ossys_templates_error()); return 1; }
  printf("windows: %s\n", ossys_templates_name(t, 0));
  if (!ossys_template_create(t, "nosuch", NULL)) printf("%s\n", ossys_templates_error());
  ossys_template_window *w = ossys_template_create(t, "main", "From C");
  if (!w) { printf("create: %s\n", ossys_templates_error()); return 1; }
  ossys_template_set(w, "host", "set by C");
  printf("ready %s\n", ossys_template_get(w, "host"));
  fflush(stdout);
  for (;;) {
    ossys_desktop_event_t e;
    ossys_template_event_t te;
    ossys_wimp_poll(-1, &e);
    if (!ossys_template_event(&e, &te)) continue;
    if (te.kind == OSSYS_TEMPLATE_CHANGED) printf("changed %s %s\n", te.gadget, te.value);
    if (te.kind == OSSYS_TEMPLATE_CLICKED) { printf("clicked %s host=%s\n", te.gadget, ossys_template_get(w, "host")); break; }
  }
  ossys_template_close(w);
  ossys_templates_free(t);
  return 0;
}
