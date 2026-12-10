/* The plain forms of !Boot and !Run, read without a shell: see plain.h. */
#include <ctype.h>
#include <stdlib.h>
#include <string.h>
#include "plain.h"

/* Text that grows (its own, so that this file needs nothing but the C library). */
struct text { char *data; size_t len, room; };

static void add(struct text *t, const char *s, size_t n) {
  if (t->len + n + 1 > t->room) {
    t->room = (t->len + n + 1) * 2;
    t->data = realloc(t->data, t->room);
    if (!t->data) abort();
  }
  memcpy(t->data + t->len, s, n);
  t->len += n;
  t->data[t->len] = 0;
}

static char *copy(const char *s) {
  struct text t = { 0 };
  add(&t, s, strlen(s));
  return t.data;
}

/* One word: its text with the variables in it put in, whether a variable stood in it unquoted (sh
   would split and expand what it stands for), whether it was exactly "$@", and, for an assignment
   NAME=value, the length of NAME. */
struct word { char *text; bool unquoted_var, all; size_t name; };

// The words of one line. `exact` is the !Run's reading: a carriage return is not white space but
// something sh would keep (so not plain), "$@" may stand as a word, ${0%/*} is the directory of
// `path`, and assignments are noted. -1 for something only a shell can make sense of.
static int words_of(const char *at, const char *app, const char *dir, bool exact, struct word **out) {
  struct word *words = NULL;
  int n = 0;
  *out = NULL;
  for (;;) {
    while (*at == ' ' || *at == '\t' || (!exact && *at == '\r')) at++;
    if (!*at || *at == '#') break;
    struct text t = { 0 };
    struct word w = { 0 };
    bool quoted = false, bad = false, name_so_far = true;
    const char *start = at;
    add(&t, "", 0);
    if (exact && !strncmp(at, "\"$@\"", 4) && (!at[4] || at[4] == ' ' || at[4] == '\t')) {
      w.all = true;
      at += 4;
    } else {
      while (*at && !bad && (quoted || (*at != ' ' && *at != '\t' && (exact || *at != '\r')))) {
        char c = *at;
        if (c == '"') { quoted = !quoted; at++; name_so_far = false; continue; }
        if (c == '$') {
          const char *value = NULL;
          size_t len = 0;
          if (!strncmp(at, "$APP", 4) && !isalnum((unsigned char)at[4]) && at[4] != '_') { value = app; len = 4; }
          else if (exact && dir && !strncmp(at, "${0%/*}", 7)) { value = dir; len = 7; }
          if (!value) { bad = true; break; }
          add(&t, value, strlen(value));
          if (!quoted) w.unquoted_var = true;
          at += len;
          name_so_far = false;
          continue;
        }
        if (c == '\\' || c == '`' || (unsigned char)c < ' ' || (!quoted && strchr("';|&<>(){}*?[]~", c))) { bad = true; break; }
        /* NAME=value: a name of plain characters, unquoted, then an unquoted "=". */
        if (exact && name_so_far && !quoted && c == '=' && at > start && !isdigit((unsigned char)*start) && !w.name) w.name = (size_t)(at - start);
        else if (!(isalnum((unsigned char)c) || c == '_')) name_so_far = false;
        if (w.name) name_so_far = false;
        add(&t, at, 1);
        at++;
      }
    }
    w.text = t.data;
    words = realloc(words, (size_t)(n + 1) * sizeof *words);
    if (!words) abort();
    words[n++] = w;
    if (bad || quoted) {
      for (int i = 0; i < n; i++) free(words[i].text);
      free(words);
      return -1;
    }
  }
  *out = words;
  return n;
}

void plain_free(char **words, int n) {
  for (int i = 0; i < n; i++) free(words[i]);
  free(words);
}

int plain_words(const char *line, const char *app, char ***out) {
  struct word *words;
  int n = words_of(line, app, NULL, false, &words);
  *out = NULL;
  if (n < 0) return -1;
  char **texts = malloc((size_t)(n ? n : 1) * sizeof *texts);
  if (!texts) abort();
  for (int i = 0; i < n; i++) texts[i] = words[i].text;
  free(words);
  if (n > 0 && strcmp(texts[0], "filer")) { plain_free(texts, n); return -1; }
  *out = texts;
  return n;
}

void plain_run_free(struct plain_run *run) {
  plain_free(run->argv, run->argc);
  plain_free(run->set, run->sets);
  *run = (struct plain_run){ 0 };
}

bool plain_run(const char *script, const char *path, const char *app, struct plain_run *out) {
  static const char FIRST[] = "#!/bin/sh";
  *out = (struct plain_run){ 0 };
  if (strncmp(script, FIRST, strlen(FIRST)) || strchr(script, '\r')) return false;
  const char *at = script + strlen(FIRST);
  at += strspn(at, " \t");
  if (*at && *at != '\n') return false;
  // What sh makes of ${0%/*}: the script's path with its last "/" and what follows it taken off.
  const char *slash = strrchr(path, '/');
  char *dir = slash ? strndup(path, (size_t)(slash - path)) : copy(path);
  if (!dir) abort();
  struct word *command = NULL;
  int count = 0;
  bool plain = true;
  /* (`at` is at the end of a line: its newline, or the end of the script.) */
  while (plain && *at) {
    at++;
    size_t len = strcspn(at, "\n");
    char *line = strndup(at, len);
    struct word *words;
    int n = words_of(line, app, dir, true, &words);
    free(line);
    at += len;
    if (n < 0) { plain = false; break; }
    if (n == 0) { free(words); continue; }
    /* (Only one command: with no exec, sh would go on to the next once the program ended.) */
    if (command) { for (int i = 0; i < n; i++) free(words[i].text); free(words); plain = false; break; }
    command = words;
    count = n;
  }
  /* An unquoted variable is exact only if sh would leave its value as it is: no field splitting, no pattern, not empty. */
  bool splits = !*app || strpbrk(app, " \t\n*?[") || !*dir || strpbrk(dir, " \t\n*?[");
  int i = 0;
  while (plain && i < count && command[i].name && !command[i].all) i++;
  int assignments = i;
  if (plain && i < count && !command[i].all && !strcmp(command[i].text, "exec")) i++;
  if (!plain || i >= count || command[i].all || command[i].text[0] != '/') plain = false;
  for (int k = i; plain && k < count; k++) {
    if (command[k].all && k != count - 1) plain = false;
    if (command[k].unquoted_var && splits) plain = false;
  }
  if (plain) {
    out->rest = command[count - 1].all;
    out->argc = count - i - (out->rest ? 1 : 0);
    out->argv = malloc((size_t)(out->argc + 1) * sizeof *out->argv);
    out->sets = assignments;
    out->set = malloc((size_t)(assignments + 1) * sizeof *out->set);
    if (!out->argv || !out->set) abort();
    for (int k = 0; k < out->argc; k++) out->argv[k] = copy(command[i + k].text);
    for (int k = 0; k < assignments; k++) out->set[k] = copy(command[k].text);
  }
  for (int k = 0; k < count; k++) free(command[k].text);
  free(command);
  free(dir);
  return plain;
}

/* ---- /home/!Boot's scripts --------------------------------------------------------------- */

/* A variable as the script has it so far: set (with its value) or unset, and whether it is exported. */
struct var { char *name, *value; bool exported; };
struct boot { const char *app; const char *(*env)(const char *name, void *ctx); void *ctx; struct var *vars; int nvars; struct plain_step *steps; int nsteps; };

static struct var *var_of(struct boot *b, const char *name) {
  for (int i = 0; i < b->nvars; i++) if (!strcmp(b->vars[i].name, name)) return &b->vars[i];
  return NULL;
}

/* What sh would make of $name now: the script's own, else what it was started with (APP among it); NULL if unset. */
static const char *value_of(struct boot *b, const char *name) {
  struct var *v = var_of(b, name);
  if (v) return v->value;
  if (!strcmp(name, "APP")) return b->app;
  return b->env ? b->env(name, b->ctx) : NULL;
}

static bool exported_of(struct boot *b, const char *name) {
  struct var *v = var_of(b, name);
  if (v) return v->exported;
  return value_of(b, name) != NULL;
}

static void var_put(struct boot *b, const char *name, const char *value, bool exported) {
  struct var *v = var_of(b, name);
  if (!v) {
    b->vars = realloc(b->vars, (size_t)(b->nvars + 1) * sizeof *b->vars);
    if (!b->vars) abort();
    v = &b->vars[b->nvars++];
    *v = (struct var){ copy(name), NULL, false };
  }
  free(v->value);
  v->value = value ? copy(value) : NULL;
  v->exported = exported;
}

static void step_add(struct boot *b, struct plain_step s) {
  b->steps = realloc(b->steps, (size_t)(b->nsteps + 1) * sizeof *b->steps);
  if (!b->steps) abort();
  b->steps[b->nsteps++] = s;
}

static bool is_name(const char *s, size_t n) {
  if (n == 0 || isdigit((unsigned char)*s)) return false;
  for (size_t i = 0; i < n; i++) if (!isalnum((unsigned char)s[i]) && s[i] != '_') return false;
  return true;
}

/* One word of a line, its variables put in. False for what only a shell can make sense of. `risky`: an unquoted
   variable whose value sh would split or expand as a pattern (where sh would: not in an assignment). `name`: for an
   unquoted NAME= at the word's start, the length of NAME (0 if none). */
static bool boot_word(const char **at_, struct boot *b, struct text *t, bool *risky, size_t *name) {
  const char *at = *at_, *start = at;
  bool dquoted = false;
  *risky = false;
  *name = 0;
  add(t, "", 0);
  while (*at && (dquoted || (*at != ' ' && *at != '\t'))) {
    char c = *at;
    if (c == '"') { dquoted = !dquoted; at++; continue; }
    if (c == '\'' && !dquoted) {
      const char *end = strchr(at + 1, '\'');
      if (!end) return false;
      for (const char *p = at + 1; p < end; p++) if ((unsigned char)*p < ' ' && *p != '\t') return false;
      add(t, at + 1, (size_t)(end - at - 1));
      at = end + 1;
      continue;
    }
    if (c == '$') {
      const char *from = at + 1, *to;
      bool braced = *from == '{';
      if (braced) from++;
      for (to = from; isalnum((unsigned char)*to) || *to == '_'; to++) {}
      if (!is_name(from, (size_t)(to - from)) || (braced && *to != '}')) return false;
      char *var = strndup(from, (size_t)(to - from));
      if (!var) abort();
      const char *value = value_of(b, var);
      free(var);
      if (!value) value = "";
      if (!dquoted && (!*value || strpbrk(value, " \t\n*?["))) *risky = true;
      add(t, value, strlen(value));
      at = to + (braced ? 1 : 0);
      continue;
    }
    if (c == '\\' || c == '`' || ((unsigned char)c < ' ' && c != '\t') || (!dquoted && strchr(";|&<>(){}*?[]~", c))) return false;
    if (c == '=' && !dquoted && !*name && at > start && is_name(start, (size_t)(at - start))) *name = (size_t)(at - start);
    add(t, at, 1);
    at++;
  }
  if (dquoted) return false;
  *at_ = at;
  return true;
}

void plain_boot_free(struct plain_step *steps, int n) {
  for (int i = 0; i < n; i++) {
    plain_free(steps[i].words, steps[i].n);
    free(steps[i].name);
    free(steps[i].value);
  }
  free(steps);
}

int plain_boot(const char *script, const char *app, const char *(*env)(const char *name, void *ctx), void *ctx, struct plain_step **out) {
  struct boot b = { app, env, ctx, NULL, 0, NULL, 0 };
  bool plain = !strchr(script, '\r');
  *out = NULL;
  for (const char *line = script; plain && *line;) {
    size_t len = strcspn(line, "\n");
    char *text_ = strndup(line, len);
    if (!text_) abort();
    line += len + (line[len] == '\n');
    /* The line's words. */
    struct text *words = NULL;
    bool *risky = NULL;
    size_t *names = NULL;
    int n = 0;
    for (const char *at = text_;;) {
      while (*at == ' ' || *at == '\t') at++;
      if (!*at || *at == '#') break;
      words = realloc(words, (size_t)(n + 1) * sizeof *words);
      risky = realloc(risky, (size_t)(n + 1) * sizeof *risky);
      names = realloc(names, (size_t)(n + 1) * sizeof *names);
      if (!words || !risky || !names) abort();
      words[n] = (struct text){ 0 };
      if (!boot_word(&at, &b, &words[n], &risky[n], &names[n])) { free(words[n].data); plain = false; break; }
      n++;
    }
    free(text_);
    if (plain && n > 0) {
      if (!strcmp(words[0].data, "filer") && !names[0]) {
        /* A `filer` line: done by the Filer itself. (A variable whose value sh would split is for the shell.) */
        char **texts = malloc((size_t)n * sizeof *texts);
        if (!texts) abort();
        for (int i = 0; i < n; i++) { if (risky[i]) plain = false; texts[i] = copy(words[i].data); }
        if (plain) step_add(&b, (struct plain_step){ PLAIN_FILER, texts, n, NULL, NULL });
        else plain_free(texts, n);
      } else if ((!strcmp(words[0].data, "export") || !strcmp(words[0].data, "unset")) && !names[0]) {
        bool unset = words[0].data[0] == 'u';
        if (n < 2) plain = false;
        for (int i = 1; plain && i < n; i++) {
          /* (Words of export are split as a command's are in some shells: an unquoted variable with spaces is for the shell.) */
          if (risky[i] || (unset && names[i])) { plain = false; break; }
          size_t nl = names[i] ? names[i] : strlen(words[i].data);
          char *nm = strndup(words[i].data, nl);
          if (!nm) abort();
          if (!is_name(nm, nl)) { free(nm); plain = false; break; }
          if (unset) {
            if (exported_of(&b, nm)) step_add(&b, (struct plain_step){ PLAIN_UNSET, NULL, 0, copy(nm), NULL });
            var_put(&b, nm, NULL, false);
          } else {
            const char *value = names[i] ? words[i].data + nl + 1 : value_of(&b, nm);
            char *kept = value ? copy(value) : NULL;
            var_put(&b, nm, kept, true);
            if (kept) step_add(&b, (struct plain_step){ PLAIN_SET, NULL, 0, copy(nm), copy(kept) });
            free(kept);
          }
          free(nm);
        }
      } else {
        /* Assignments alone: NAME=value ... (with a command after them, the command is for the shell). Exported
           only if the name already was: then it reaches the environment, as in sh. */
        for (int i = 0; plain && i < n; i++) if (!names[i]) plain = false;
        for (int i = 0; plain && i < n; i++) {
          char *nm = strndup(words[i].data, names[i]);
          if (!nm) abort();
          bool exported = exported_of(&b, nm);
          var_put(&b, nm, words[i].data + names[i] + 1, exported);
          if (exported) step_add(&b, (struct plain_step){ PLAIN_SET, NULL, 0, copy(nm), copy(words[i].data + names[i] + 1) });
          free(nm);
        }
      }
    }
    for (int i = 0; i < n; i++) free(words[i].data);
    free(words);
    free(risky);
    free(names);
  }
  for (int i = 0; i < b.nvars; i++) { free(b.vars[i].name); free(b.vars[i].value); }
  free(b.vars);
  if (!plain) { plain_boot_free(b.steps, b.nsteps); return -1; }
  *out = b.steps;
  return b.nsteps;
}
