// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c
/* The system's file chooser (ADR 0139), for tests/e2e/desktop.spec.ts: `choosetest [types] [start]` asks for a file
   (types as "txt,md"; start the directory it opens at), and says what came back, "chosen <n> <paths, with commas>",
   or "refused" if it could not ask. With `cat` after the types, it then prints the first line of the file chosen (or
   "unreadable"), which a confined caller reaches only by the loan. `choosetest save <start> <name>` asks where to save
   (ask-file, ADR 0164), with types, a question of each kind, a further button and one for more; it says "chosen" as
   above, then "button <b> filter <f> values <v,v>", and writes "saved" to the file. */
#include <stdio.h>
#include <string.h>
#include <ossys/wimp.h>

static ossys_handle ask_save(const char *start, const char *name, uint32_t *id) {
  const char *text[] = { "text/plain", "*.note" }, *encodings[] = { "UTF-8", "Latin-1" }, *buttons[] = { "Save a copy" };
  ossys_desktop_file_filter_t filters[] = { { "All files", { NULL, 0 } }, { "Notes", { text, 2 } } };
  ossys_desktop_file_question_t questions[] = { { "Backup", { NULL, 0 }, "off" }, { "Encoding", { encodings, 2 }, "UTF-8" } };
  ossys_desktop_file_ask_t ask = { "Save the note", start, OSSYS_DESKTOP_FILE_ASK_KIND_SAVE, name, { filters, 2 }, 0, { questions, 2 }, { buttons, 1 }, "More...", true, false };
  ossys_handle choice = 0;
  if (ossys_desktop_wimp_ask_file(ossys_wimp(), ask, &choice, NULL) != 0) return 0;
  ossys_desktop_file_choice_id(choice, id);
  return choice;
}

int main(int argc, char **argv) {
  uint32_t id = 0;
  bool save = argc > 3 && !strcmp(argv[1], "save");
  const char *types = argc > 1 && strcmp(argv[1], "-") ? argv[1] : NULL, *start = argc > 2 ? argv[2] : NULL;
  bool cat = argc > 3 && !save && !strcmp(argv[3], "cat");
  ossys_handle choice = save ? ask_save(argv[2], argv[3], &id) : ossys_choose_file(NULL, start, types, false, false, &id);
  if (!choice) { printf("refused\n"); return 1; }
  for (;;) {
    ossys_desktop_event_t e;
    ossys_wimp_poll(-1, &e);
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_FILE_CHOSEN || e.target != id) continue;
    char paths[4096];
    snprintf(paths, sizeof paths, "%s", e.text);
    for (char *s = paths; *s; s++) if (*s == '\n') *s = ',';
    printf("chosen %d %s\n", e.index, paths);
    if (save) {
      ossys_desktop_file_answer_t a;
      if (ossys_desktop_file_choice_answer(choice, &a, NULL) == 0) printf("button %d filter %u values %s,%s\n", a.button, a.filter, a.values.items[0], a.values.items[1]);
      FILE *f = e.index > 0 ? fopen(paths, "w") : NULL;
      if (f) { fprintf(f, "saved\n"); fclose(f); printf("written\n"); }
      else if (e.index > 0) printf("unwritable\n");
    }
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
