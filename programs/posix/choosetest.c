// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c
/* The system's file chooser (ADR 0139), for tests/e2e/desktop.spec.ts: `choosetest [types] [start]` asks for a file
   (types as "txt,md"; start the directory it opens at), and says what came back, "chosen <n> <paths, with commas>",
   or "refused" if it could not ask. With `cat` after the types, it then prints the first line of the file chosen (or
   "unreadable"), which a confined caller reaches only by the loan. */
#include <stdio.h>
#include <string.h>
#include <ossys/wimp.h>

int main(int argc, char **argv) {
  uint32_t id = 0;
  const char *types = argc > 1 && strcmp(argv[1], "-") ? argv[1] : NULL, *start = argc > 2 ? argv[2] : NULL;
  bool cat = argc > 3 && !strcmp(argv[3], "cat");
  ossys_handle choice = ossys_choose_file(NULL, start, types, false, false, &id);
  if (!choice) { printf("refused\n"); return 1; }
  for (;;) {
    ossys_desktop_event_t e;
    ossys_wimp_poll(-1, &e);
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_FILE_CHOSEN || e.target != id) continue;
    char paths[4096];
    snprintf(paths, sizeof paths, "%s", e.text);
    for (char *s = paths; *s; s++) if (*s == '\n') *s = ',';
    printf("chosen %d %s\n", e.index, paths);
    if (cat && e.index > 0) {
      char line[256] = "";
      paths[strcspn(paths, ",")] = 0;
      FILE *f = fopen(paths, "r");
      if (!f || !fgets(line, sizeof line, f)) printf("unreadable\n");
      else printf("read %s", line);
      if (f) fclose(f);
    }
    fflush(stdout);
    ossys_drop(choice);
    return 0;
  }
}
