/* Languages: what a document's text is coloured as. The desktop colours it (Wimp's set-text-view);
   Edit says which language, from the file's name or its #! line, unless the user chose one. */
#include <ctype.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include "edit.h"

const struct language LANGUAGES[] = {
  { "c", "C" }, { "cpp", "C++" }, { "python", "Python" }, { "javascript", "JavaScript" }, { "typescript", "TypeScript" },
  { "shell", "Shell" }, { "html", "HTML" }, { "css", "CSS" }, { "json", "JSON" }, { "markdown", "Markdown" },
  { "makefile", "Makefile" }, { "fortran", "Fortran" }, { "rust", "Rust" }, { "go", "Go" }, { "java", "Java" },
  { "sql", "SQL" }, { "yaml", "YAML" }, { "toml", "TOML" }, { "ini", "INI" }, { "lua", "Lua" }, { "perl", "Perl" },
  { "ruby", "Ruby" }, { "asm", "Assembly" }, { BBC_BASIC, "BBC BASIC" },
};
const size_t LANGUAGE_COUNT = COUNT(LANGUAGES);

/* Extensions (without the dot, any case), then the language. */
static const char *const BY_EXTENSION[][2] = {
  { "c", "c" }, { "h", "c" }, { "cc", "cpp" }, { "cpp", "cpp" }, { "cxx", "cpp" }, { "c++", "cpp" }, { "hh", "cpp" },
  { "hpp", "cpp" }, { "hxx", "cpp" }, { "ipp", "cpp" }, { "py", "python" }, { "pyw", "python" }, { "pyi", "python" },
  { "js", "javascript" }, { "mjs", "javascript" }, { "cjs", "javascript" }, { "jsx", "javascript" }, { "ts", "typescript" },
  { "mts", "typescript" }, { "cts", "typescript" }, { "tsx", "typescript" }, { "sh", "shell" }, { "bash", "shell" },
  { "zsh", "shell" }, { "ksh", "shell" }, { "html", "html" }, { "htm", "html" }, { "xhtml", "html" }, { "xml", "html" },
  { "svg", "html" }, { "css", "css" }, { "json", "json" }, { "md", "markdown" }, { "markdown", "markdown" },
  { "mk", "makefile" }, { "f", "fortran" }, { "for", "fortran" }, { "f77", "fortran" }, { "f90", "fortran" },
  { "f95", "fortran" }, { "f03", "fortran" }, { "f08", "fortran" }, { "rs", "rust" }, { "go", "go" }, { "java", "java" },
  { "sql", "sql" }, { "yaml", "yaml" }, { "yml", "yaml" }, { "toml", "toml" }, { "ini", "ini" }, { "cfg", "ini" },
  { "conf", "ini" }, { "lua", "lua" }, { "pl", "perl" }, { "pm", "perl" }, { "rb", "ruby" }, { "s", "asm" }, { "asm", "asm" },
  { "wat", "asm" }, { "bas", BBC_BASIC }, { "bbc", BBC_BASIC },
};
/* Whole names. */
static const char *const BY_NAME[][2] = {
  { "Makefile", "makefile" }, { "makefile", "makefile" }, { "GNUmakefile", "makefile" }, { "!Boot", "shell" },
  { ".bashrc", "shell" }, { ".profile", "shell" }, { ".bash_profile", "shell" }, { "gitconfig", "ini" }, { ".gitconfig", "ini" },
  { "Rakefile", "ruby" }, { "Gemfile", "ruby" },
};
/* Interpreters a #! line names (its program's last part, or what follows env). */
static const char *const BY_INTERPRETER[][2] = {
  { "sh", "shell" }, { "bash", "shell" }, { "dash", "shell" }, { "zsh", "shell" }, { "ksh", "shell" }, { "python", "python" },
  { "python3", "python" }, { "python-sci", "python" }, { "node", "javascript" }, { "qjs", "javascript" }, { "perl", "perl" },
  { "ruby", "ruby" }, { "lua", "lua" }, { "make", "makefile" },
};

static const char *by_interpreter(const char *text) {
  if (strncmp(text, "#!", 2)) return "";
  const char *line = text + 2, *end = strchr(line, '\n');
  size_t len = end ? (size_t)(end - line) : strlen(line);
  /* The words of the line: the program, and for env, the first that is not an option. */
  char word[64];
  const char *at = line, *stop = line + len;
  bool after_env = false;
  while (at < stop) {
    while (at < stop && (*at == ' ' || *at == '\t')) at++;
    const char *start = at;
    while (at < stop && *at != ' ' && *at != '\t') at++;
    size_t n = (size_t)(at - start);
    if (!n || n >= sizeof word) break;
    memcpy(word, start, n);
    word[n] = 0;
    const char *slash = strrchr(word, '/'), *name = slash ? slash + 1 : word;
    if (!after_env && !strcmp(name, "env")) { after_env = true; continue; }
    if (after_env && name[0] == '-') continue;
    for (size_t i = 0; i < COUNT(BY_INTERPRETER); i++) {
      size_t k = strlen(BY_INTERPRETER[i][0]);
      /* (python3.14 is python3.) */
      if (!strncmp(name, BY_INTERPRETER[i][0], k) && (!name[k] || name[k] == '.' || (name[k] >= '0' && name[k] <= '9'))) return BY_INTERPRETER[i][1];
    }
    return "";
  }
  return "";
}

/* RISC OS's types for BBC BASIC, a ",xxx" at the end of a name: kept tokenised, and kept as text. */
static bool riscos_type(const char *name, const char *type) {
  size_t n = strlen(name);
  return n > 4 && name[n - 4] == ',' && !strcasecmp(name + n - 3, type);
}

bool basic_named(const char *path) { return path && riscos_type(path, "ffb"); }

bool riscos_file(const char *path) {
  size_t n = path ? strlen(path) : 0;
  if (n > 4 && path[n - 4] == ',' && isxdigit((unsigned char)path[n - 3]) && isxdigit((unsigned char)path[n - 2]) && isxdigit((unsigned char)path[n - 1])) return true;
  /* (Looked for only for a file that is not UTF-8: a look at each directory on the way named !Something.) */
  char *dir = keep(path);
  bool found = false;
  for (char *slash; !found && (slash = strrchr(dir, '/'));) {
    *slash = 0;
    const char *last = strrchr(dir, '/');
    last = last ? last + 1 : dir;
    if (last[0] != '!') continue;
    char *run = keepf("%s/!Run,feb", dir);
    found = access(run, F_OK) == 0;
    free(run);
  }
  free(dir);
  return found;
}

const char *language_of(const char *path, const char *text) {
  const char *slash = path ? strrchr(path, '/') : NULL, *name = slash ? slash + 1 : path ? path : "";
  for (size_t i = 0; i < COUNT(BY_NAME); i++) if (!strcmp(name, BY_NAME[i][0])) return BY_NAME[i][1];
  if (riscos_type(name, "ffb") || riscos_type(name, "fd1")) return BBC_BASIC;
  const char *dot = strrchr(name, '.');
  if (dot && dot != name) {
    for (size_t i = 0; i < COUNT(BY_EXTENSION); i++) if (!strcasecmp(dot + 1, BY_EXTENSION[i][0])) return BY_EXTENSION[i][1];
  }
  return by_interpreter(text ? text : "");
}

const char *language_name(const char *id) {
  for (size_t i = 0; i < LANGUAGE_COUNT; i++) if (!strcmp(LANGUAGES[i].id, id)) return LANGUAGES[i].name;
  return "None";
}
