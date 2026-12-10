/* The Filer's reading of an application's !Run of the plain form, on its own:
       plaintest <list>
   reads each line of the list, "<file>\t<path>\t<app>", and the file as a !Run whose path is
   <path>, with APP <app>, and prints a line of JSON for
   each: what plain_run made of it, or null. packages/personalities/test/run-plain.test.ts holds
   it to the cases launch.ts is held to. */
#include <stdio.h>
#include <stdlib.h>
#include "../../packages/apps/!Filer/plain.c"

static void string(const char *s) {
  putchar('"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') printf("\\%c", c);
    else if (c < 0x20) printf("\\u%04x", c);
    else putchar(c);
  }
  putchar('"');
}

static const char *from_env(const char *name, void *ctx) { (void)ctx; return getenv(name); }

/* plaintest --boot <file> <app>: reads the file as /home/!Boot's !Boot of the plain form (plain_boot), with this
   program's own environment as what the script would have been given, and prints a line of JSON: null if it is not
   plain, else the environment it leaves ("env", what sh would have exported, applied here to this program's own) and
   its `filer` lines ("filer"). packages/personalities/test/run-plain.test.ts holds it to what sh makes of the same. */
static int boot(const char *file, const char *app) {
  extern char **environ;
  static char script[65536];
  FILE *f = fopen(file, "rb");
  size_t n = f ? fread(script, 1, sizeof script - 1, f) : 0;
  if (f) fclose(f);
  script[n] = 0;
  struct plain_step *steps;
  int count = plain_boot(script, app, from_env, NULL, &steps);
  if (count < 0) { puts("null"); return 0; }
  printf("{\"filer\":[");
  int lines = 0;
  for (int i = 0; i < count; i++) {
    if (steps[i].kind == PLAIN_SET) setenv(steps[i].name, steps[i].value, 1);
    else if (steps[i].kind == PLAIN_UNSET) unsetenv(steps[i].name);
    else {
      printf("%s[", lines++ ? "," : "");
      for (int k = 0; k < steps[i].n; k++) { if (k) putchar(','); string(steps[i].words[k]); }
      putchar(']');
    }
  }
  printf("],\"env\":{");
  for (int i = 0; environ[i]; i++) {
    char *equals = strchr(environ[i], '=');
    if (!equals) continue;
    *equals = 0;
    printf("%s", i ? "," : "");
    string(environ[i]);
    putchar(':');
    string(equals + 1);
    *equals = '=';
  }
  printf("}}\n");
  plain_boot_free(steps, count);
  return 0;
}

int main(int argc, char **argv) {
  char line[1024];
  if (argc == 4 && !strcmp(argv[1], "--boot")) return boot(argv[2], argv[3]);
  FILE *list = argc > 1 ? fopen(argv[1], "r") : NULL;
  if (!list) { perror("plaintest"); return 1; }
  while (fgets(line, sizeof line, list)) {
    char *path = strchr(line, '\t'), *app = path ? strchr(path + 1, '\t') : NULL;
    if (!app) continue;
    *path++ = 0;
    *app++ = 0;
    app[strcspn(app, "\n")] = 0;
    char script[8192];
    FILE *f = fopen(line, "rb");
    size_t n = f ? fread(script, 1, sizeof script - 1, f) : 0;
    if (f) fclose(f);
    script[n] = 0;
    struct plain_run run;
    if (!plain_run(script, path, app, &run)) { puts("null"); continue; }
    printf("{\"argv\":[");
    for (int k = 0; k < run.argc; k++) { if (k) putchar(','); string(run.argv[k]); }
    printf("],\"rest\":%s,\"set\":[", run.rest ? "true" : "false");
    for (int k = 0; k < run.sets; k++) {
      char *equals = strchr(run.set[k], '=');
      *equals = 0;
      printf("%s[", k ? "," : "");
      string(run.set[k]);
      putchar(',');
      string(equals + 1);
      putchar(']');
    }
    printf("]}\n");
    plain_run_free(&run);
  }
  fclose(list);
  return 0;
}
