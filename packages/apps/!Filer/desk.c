/* The desktop's registrations: the Filer is the desktop, and what applications
   register with the desktop is kept here, in this program's memory, not among the system
   variables:
     - the run action of each file type (what a double-click on a file of that type starts);
     - Configure's plug-in sections (a name and the section's JSON file);
     - the name each application shows under its icon on the icon bar, where it is not its own
       name without the "!" (/apps/Utilities/!Apps: "Apps").
   Nothing here is stored: the tables are filled from the !Boot files each time the Filer starts,
   and what the user sets by hand lasts until the Filer ends. (The backdrop and the pins, which
   `filer` sets too, are stored options, kept as the Choices are.)

   They are changed and read with `filer` commands:
       filer sprites <directory>          the directory's sprites join the desktop's pool, each
                                          replacing the sprite of its name (the last applied wins)
       filer type <ext> <program> [args]  files of that type are run by the program
       filer untype <ext>                 ... are no longer
       filer types                        the table: "<ext>\t<program and arguments>" to a line
       filer openwith <ext> <label> [--if <path>] <program> [args]
                                          a second way to open files of that type: the file's menu has <label>,
                                          which starts the program with the file (only while <path> is executable)
       filer unopenwith <ext> [<label>]   ... no longer (every one of the type, without a label)
       filer openwiths                    "<ext>\t<label>\t<program and arguments>" to a line
       filer section <name> <file>        Configure shows the section in that file
       filer unsection <name>
       filer sections                     "<name>\t<file>" to a line
       filer barname <name>               the application's name on the icon bar
       filer barname <directory> <name>   ... that application's (from anywhere: a shell)
       filer barnames                     "<directory>\t<name>" to a line
       filer service <manifest>           declares the service in that manifest      (trusted)
       filer grant <interface>            grants the application that interface      (trusted)
       filer open <directory>             shows the directory in a viewer  (over the socket only)
       filer menu <application> <directory>  a menu to open it, titled with the application's
                                          name on the bar  (the same: !Apps's icon)
       filer backdrop [<picture> [--scaled|--tiled|--centred] | --texture <name> | --none]
                                          the desktop's background (ops.c): what it is, or set
       filer pin <path> [<x> <y>]         pinned on the pinboard (where a drop would put it, or there)
       filer unpin <path>                 every pin of it taken off
       filer pins                         "<x>\t<y>\t<path>" to a line ("\t(not found now)" after one kept, not shown)
       filer session rename <name> <new> a suspended session renamed, its frozen programs sealed again (session.c)
       filer session delete <name>       a suspended session deleted (and no longer the one the start resumes)
       filer session checkpoint [<name>] the session kept now, carrying on, if anything was done since the last
   which reach this program in two ways:
     - An application's !Boot is a shell script of them, with $APP standing for the application's
       directory. One that is nothing but plain `filer` lines (comments, blank lines and a "#!"
       line apart; words that are plain or in double quotes, with no variable but $APP) is acted
       on here, with nothing started: every !Boot in /apps is such. Any other is run by /bin/sh,
       but only for an application that is trusted (a real path under /apps on /apps's own
       filing system: `trusted` in ops.c); elsewhere its plain `filer` lines alone are acted on
       and the rest is not run, since a !Boot is run merely because its directory was opened.
     - /bin/filer (programs/system/filer.c) sends one over the local socket "@ossys-filer" this
       program listens on: a line "<token>\t<verb>\t<argument>..." answered by "ok" or
       "error <why>" and then whatever the command prints.
   The trusted commands are honoured only for a trusted application: from its !Boot acted on here,
   or from its !Boot as a script, which is known by the token this program put in its
   environment (FILER_TOKEN, sixteen random bytes that last as long as the script runs). From
   anywhere else, a shell included, they are refused: the trusted-command rule
   is not got round by asking the Filer. */
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include "filer.h"
#include "plain.h"

#define SOCKET "ossys-filer"
#define LINE_MOST 4096
/* Where ServedFS mounts the trees programs serve. */
#define SERVED "/tmp/served"
#define CLIENTS_MOST 8

/* ---- The tables ------------------------------------------------------------------------------------ */

struct type { char *ext; char **argv; int argc; };
static struct type *types;
static int types_len;
struct section { char *name, *file; };
static struct section *sections;
static int sections_len;
/* Second ways to open a type (`filer openwith`): entries of a file's menu, beside the run action a double-click has. */
struct alt { char *ext, *label, *needs; char **argv; int argc; };
static struct alt *alts;
static int alts_len;
/* Names on the icon bar: an application's directory, and the name under its icon there. */
static struct section *barnames;
static int barnames_len;

const char *bar_name(const char *dir) {
  for (int i = 0; i < barnames_len; i++) if (!strcmp(barnames[i].name, dir)) return barnames[i].file;
  return leaf(dir) + (*leaf(dir) == '!');
}

static void barname_set(const char *dir, const char *name) {
  for (int i = 0; i < barnames_len; i++) if (!strcmp(barnames[i].name, dir)) { free(barnames[i].file); barnames[i].file = keep(name); return; }
  barnames = regrab(barnames, (size_t)(barnames_len + 1) * sizeof *barnames);
  barnames[barnames_len++] = (struct section){ keep(dir), keep(name) };
}

static struct type *type_at(const char *ext) {
  for (int i = 0; i < types_len; i++) if (!strcmp(types[i].ext, ext)) return &types[i];
  return NULL;
}

char **type_action(const char *ext, int *argc) {
  struct type *t = type_at(ext);
  if (argc) *argc = t ? t->argc : 0;
  return t ? t->argv : NULL;
}

/* The k'th second way to open files of a type that can be offered now (its `--if` file, when it has one, is executable). */
const struct alt *alt_nth(const char *ext, int k) {
  for (int i = 0; i < alts_len; i++) {
    if (strcmp(alts[i].ext, ext) || (alts[i].needs && access(alts[i].needs, X_OK) != 0)) continue;
    if (k-- == 0) return &alts[i];
  }
  return NULL;
}

const char *alt_label(const struct alt *a) { return a->label; }
char **alt_action(const struct alt *a, int *argc) { *argc = a->argc; return a->argv; }

static void alt_unset(const char *ext, const char *label) {
  for (int i = 0; i < alts_len; i++) {
    if (strcmp(alts[i].ext, ext) || (label && strcmp(alts[i].label, label))) continue;
    for (int k = 0; k < alts[i].argc; k++) free(alts[i].argv[k]);
    free(alts[i].argv);
    free(alts[i].ext);
    free(alts[i].label);
    free(alts[i].needs);
    memmove(&alts[i], &alts[i + 1], (size_t)(alts_len - i - 1) * sizeof *alts);
    alts_len--;
    i--;
  }
}

/* A type as the table names it: an extension in lower case, without a dot before it. False if it is not one a file can have. */
static bool type_name(const char *given, char out[16]) {
  size_t n;
  given += strspn(given, ".");
  n = strlen(given);
  if (n == 0 || n > 15) return false;
  for (size_t i = 0; i <= n; i++) {
    if (given[i] && !isalnum((unsigned char)given[i])) return false;
    out[i] = (char)tolower((unsigned char)given[i]);
  }
  return true;
}

static void type_unset(const char *ext) {
  struct type *t = type_at(ext);
  if (!t) return;
  for (int i = 0; i < t->argc; i++) free(t->argv[i]);
  free(t->argv);
  free(t->ext);
  memmove(t, t + 1, (size_t)(types + types_len - (t + 1)) * sizeof *t);
  types_len--;
}

/* Sets a type's run action (the last to set one has it). */
static void type_set(const char *ext, char *const argv[], int argc) {
  type_unset(ext);
  types = regrab(types, (size_t)(types_len + 1) * sizeof *types);
  struct type *t = &types[types_len++];
  *t = (struct type){ keep(ext), grab((size_t)argc * sizeof *t->argv), argc };
  for (int i = 0; i < argc; i++) t->argv[i] = keep(argv[i]);
}

static void section_unset(const char *name) {
  for (int i = 0; i < sections_len; i++) {
    if (strcmp(sections[i].name, name)) continue;
    free(sections[i].name);
    free(sections[i].file);
    memmove(&sections[i], &sections[i + 1], (size_t)(sections_len - i - 1) * sizeof *sections);
    sections_len--;
    return;
  }
}

/* ---- Trees programs serve -------------------------------------------------------------------------- */

/* A tree a program serves under /tmp/served (an archive opened as a directory), as the program said with `filer
   served`: viewers in it are titled by what it is (the archive's own path), and the program is told on its socket
   when the first viewer in the tree opens ("viewed") and when the last closes ("unviewed"), so that it may end. None
   until such a program says so: until then nothing here is done. */
struct served { char *mount, *title, *socket; int viewers; };
static struct served *serveds;
static int serveds_len;

bool served_any(void) { return serveds_len > 0; }

static struct served *served_at(const char *mount) {
  for (int i = 0; i < serveds_len; i++) if (!strcmp(serveds[i].mount, mount)) return &serveds[i];
  return NULL;
}

static void served_forget(struct served *s) {
  free(s->mount); free(s->title); free(s->socket);
  *s = serveds[--serveds_len];
}

const char *served_title(const char *path) {
  for (int i = 0; i < serveds_len; i++) {
    size_t n = strlen(serveds[i].mount);
    if (!strncmp(path, serveds[i].mount, n) && (path[n] == 0 || path[n] == '/')) return text("%s%s", serveds[i].title, path + n);
  }
  return NULL;
}

/* A word to the program, on its abstract socket, without waiting: false if nobody listens there now. */
static bool served_tell(const struct served *s, const char *word) {
  struct sockaddr_un name = { .sun_family = AF_UNIX };
  size_t n = strlen(s->socket + 1);
  memcpy(name.sun_path + 1, s->socket + 1, n);
  /* (A local connection to a program listening is made at once.) */
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return true;
  bool there = connect(fd, (struct sockaddr *)&name, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + n)) == 0;
  /* (A few bytes into a socket just made: they go at once.) */
  if (there) there = write(fd, word, strlen(word)) >= 0;
  else there = errno != ECONNREFUSED && errno != ENOENT;
  close(fd);
  return there;
}

void served_counted(void) {
  for (int i = serveds_len - 1; i >= 0; i--) {
    struct served *s = &serveds[i];
    int n = view_count_under(s->mount);
    if ((n > 0) != (s->viewers > 0) && !served_tell(s, n > 0 ? "viewed\n" : "unviewed\n")) { served_forget(s); continue; }
    s->viewers = n;
  }
}

/* `filer served <mount> <title> <@socket>` and `filer unserved <mount>`. */
static const char *served_command(char *const words[], int n) {
  const char *mount = words[1];
  if (strncmp(mount, SERVED "/", strlen(SERVED) + 1) || !mount[strlen(SERVED) + 1] || strchr(mount + strlen(SERVED) + 1, '/') || strpbrk(mount, "\t\n"))
    return text("'%s' is not a tree in %s", mount, SERVED);
  struct served *s = served_at(mount);
  if (n == 2) { if (s) served_forget(s); view_retitle(); return NULL; }
  const char *title = words[2], *socket_ = words[3];
  if (*title != '/' || strpbrk(title, "\t\n")) return "a served tree's title is a whole path";
  if (*socket_ != '@' || strlen(socket_) < 2 || strlen(socket_) > 100 || strpbrk(socket_, " \t\n")) return "a served tree's program is named by its abstract socket, @<name>";
  if (s) served_forget(s);
  serveds = regrab(serveds, (size_t)(serveds_len + 1) * sizeof *serveds);
  serveds[serveds_len++] = (struct served){ keep(mount), keep(title), keep(socket_), view_count_under(mount) };
  view_retitle();
  return NULL;
}

/* ---- The commands ---------------------------------------------------------------------------------- */

static const char HELP[] =
  "filer: tells the Filer, which is the desktop, what an application has for it.\n"
  "  filer sprites <directory>           use the directory's sprites (SVG or PNG files, named as the\n"
  "                                      sprites): each replaces the icon of its name, the rest stay\n"
  "  filer type <ext> <program> [args]   run files of that type with the program\n"
  "  filer untype <ext>                  forget a type's run action\n"
  "  filer types                         list the run actions\n"
  "  filer openwith <ext> <label> [--if <path>] <program> [args]\n"
  "                                      a second way to open the type: <label> on a file's menu starts the\n"
  "                                      program with the file (offered only while <path> is executable)\n"
  "  filer unopenwith <ext> [<label>]    take them away\n"
  "  filer openwiths                     list them\n"
  "  filer section <name> <file>         give Configure a section (a JSON file)\n"
  "  filer unsection <name>              take it away\n"
  "  filer sections                      list Configure's sections from applications\n"
  "  filer barname <name>                the name under the application's icon on the icon bar\n"
  "                                      (its own name without the '!' when none is set)\n"
  "  filer barname <directory> <name>    the same for that application (from a shell)\n"
  "  filer barnames                      list the names set\n"
  "  filer service <manifest>            declare a service  (only in the !Boot of an application in /apps)\n"
  "  filer grant <interface>             grant the application an interface  (the same)\n"
  "  filer open <directory>              show a directory in a viewer\n"
  "  filer home                          act on /home/!Boot, the user's own, again (when their storage is connected)\n"
  "  filer home make                     make /home/!Boot (its !Boot, !Run and Choices) if it is not there\n"
  "  filer backdrop                      say what the desktop's background is\n"
  "  filer backdrop <picture> [--scaled|--tiled|--centred]\n"
  "                                      show a picture (PNG, JPEG, GIF, WebP or SVG) as the background; run it\n"
  "                                      again after the file changes to show it as it now is\n"
  "  filer backdrop --texture <name>     a texture of /sys/backdrops (Stone, ...)  ;  --none: the colour alone\n"
  "  filer pin <path> [<x> <y>]          pin a file, directory or application on the pinboard (at x, y)\n"
  "  filer unpin <path>                  take its pins off the pinboard\n"
  "  filer pins                          list the pins: x, y and path, a tab between (and \"(not found now)\")\n"
  "  filer profile list                  list the profiles (sets of the settings of how things look): each one's directory\n"
  "                                      in /home/!Boot/Profiles, name, kind of device made on, \"used\" if in use here, and\n"
  "                                      \"run\" if it has a !Run of its own\n"
  "  filer profile use <profile>         have this browser use it (its directory's name or its name; Main is the first)\n"
  "  filer profile new <name>            make one, a copy of the one in use, and use it\n"
  "  filer profile copy <profile> <name> make a copy, without using it\n"
  "  filer profile rename <profile> <name>  ;  filer profile delete <profile>\n"
  "  filer served <mount> <title> <@socket>\n"
  "                                      a tree a program serves in /tmp/served: its viewers titled <title>, and the\n"
  "                                      program told on its socket when its first viewer opens and its last closes\n"
  "  filer unserved <mount>              forget it\n"
  "  filer session rename <name> <new>   rename a suspended session (in /home/!Boot/snapshots)\n"
  "  filer session delete <name>         delete a suspended session\n"
  "  filer session checkpoint [<name>]   keep the session now and carry on (as the session resumed, else Automatic), if anything was done since the last\n"
  "An application's !Boot is a shell script of these, with $APP for its directory.\n"
  "Types, second ways to open them, sections and names set here are not kept when the Filer ends (the !Boot files are read again);\n"
  "the backdrop and the pins are kept, as the desktop's other settings are.\n";

static bool spaced(const char *word) { return word[strcspn(word, " \t\r\n")] != 0; }

/* Does one command: `words` are the verb and its arguments. `real` is the real path of the
   trusted application it is done for, or NULL (anyone else: another application's !Boot, a
   shell); `app` the directory of the application whose !Boot it is, trusted or not (NULL from a
   shell). What it prints is added to `out`. NULL, or what was wrong (text that lasts as text()'s does). */
const char *filer_do(char *const words[], int n, const char *real, const char *app, struct buf *out) {
  const char *verb = n > 0 ? words[0] : "", *why = "failed";
  char ext[16];
  /* (From anywhere, a !Boot or a shell alike: applied now, the sprite of a name applied last winning. ops.c) */
  if (!strcmp(verb, "sprites") && n == 2) return sprites_command(words[1]);
  if (!strcmp(verb, "type") && n >= 3) {
    if (!type_name(words[1], ext)) return text("'%s' is not a file type (an extension: letters and digits)", words[1]);
    if (!strcmp(ext, "py")) return "Python programs are run by Python";
    if (!strcmp(ext, "js") || !strcmp(ext, "mjs") || !strcmp(ext, "cjs")) return "JavaScript programs are run by node";
    if (!*words[2]) return "no program given";
    type_set(ext, words + 2, n - 2);
    return NULL;
  }
  if (!strcmp(verb, "untype") && n == 2) {
    if (!type_name(words[1], ext) || !type_at(ext)) return text("no run action is set for '%s'", words[1]);
    type_unset(ext);
    return NULL;
  }
  if (!strcmp(verb, "types") && n == 1) {
    for (int i = 0; i < types_len; i++) {
      buf_addf(out, "%s\t", types[i].ext);
      for (int k = 0; k < types[i].argc; k++) buf_addf(out, "%s%s", k ? " " : "", types[i].argv[k]);
      buf_add(out, "\n");
    }
    return NULL;
  }
  if (!strcmp(verb, "openwith") && n >= 4) {
    int at = 3;
    const char *needs = NULL;
    if (!type_name(words[1], ext)) return text("'%s' is not a file type (an extension: letters and digits)", words[1]);
    if (!*words[2] || strlen(words[2]) > 40 || strpbrk(words[2], "\t\n")) return "a menu entry is 1 to 40 characters on one line";
    if (!strcmp(words[3], "--if")) {
      if (n < 6 || *words[4] != '/' || strpbrk(words[4], "\t\n")) return "--if takes the whole path of a program, then the program to start";
      needs = words[4];
      at = 5;
    }
    if (!*words[at]) return "no program given";
    alt_unset(ext, words[2]);
    alts = regrab(alts, (size_t)(alts_len + 1) * sizeof *alts);
    struct alt *a = &alts[alts_len++];
    *a = (struct alt){ keep(ext), keep(words[2]), needs ? keep(needs) : NULL, grab((size_t)(n - at) * sizeof *a->argv), n - at };
    for (int i = 0; i < n - at; i++) a->argv[i] = keep(words[at + i]);
    return NULL;
  }
  if (!strcmp(verb, "unopenwith") && (n == 2 || n == 3)) {
    if (!type_name(words[1], ext)) return text("'%s' is not a file type (an extension: letters and digits)", words[1]);
    alt_unset(ext, n == 3 ? words[2] : NULL);
    return NULL;
  }
  if (!strcmp(verb, "openwiths") && n == 1) {
    for (int i = 0; i < alts_len; i++) {
      buf_addf(out, "%s\t%s\t", alts[i].ext, alts[i].label);
      for (int k = 0; k < alts[i].argc; k++) buf_addf(out, "%s%s", k ? " " : "", alts[i].argv[k]);
      buf_add(out, "\n");
    }
    return NULL;
  }
  if (!strcmp(verb, "section") && n == 3) {
    if (!*words[1] || strpbrk(words[1], "\t\n") || *words[2] != '/' || strpbrk(words[2], "\t\n")) return "a section is a name and the whole path of its file";
    section_unset(words[1]);
    sections = regrab(sections, (size_t)(sections_len + 1) * sizeof *sections);
    sections[sections_len++] = (struct section){ keep(words[1]), keep(words[2]) };
    return NULL;
  }
  if (!strcmp(verb, "unsection") && n == 2) { section_unset(words[1]); return NULL; }
  if (!strcmp(verb, "sections") && n == 1) {
    for (int i = 0; i < sections_len; i++) buf_addf(out, "%s\t%s\n", sections[i].name, sections[i].file);
    return NULL;
  }
  if (!strcmp(verb, "barname") && (n == 2 || n == 3)) {
    const char *dir = n == 3 ? words[1] : app, *name = words[n - 1];
    if (!dir) return "give the application's directory first (only a !Boot may leave it out)";
    if (*dir != '/' || *leaf(dir) != '!' || strpbrk(dir, "\t\n")) return text("'%s' is not an application's whole path", dir);
    if (!*name || strlen(name) > 40 || strpbrk(name, "\t\n")) return "a name on the icon bar is 1 to 40 characters on one line";
    barname_set(dir, name);
    return NULL;
  }
  if (!strcmp(verb, "barnames") && n == 1) {
    for (int i = 0; i < barnames_len; i++) buf_addf(out, "%s\t%s\n", barnames[i].name, barnames[i].file);
    return NULL;
  }
  if ((!strcmp(verb, "service") || !strcmp(verb, "grant")) && n == 2) {
    bool service = *verb == 's';
    if (!real) return text("only the !Boot of an application in %s may %s", APPS, service ? "declare a service" : "grant an interface");
    if (spaced(words[1]) || !*words[1]) return text("'%s' is not %s", words[1], service ? "a manifest's path" : "an interface");
    if (command(service ? text("svload %s", words[1]) : text("grant %s %s", real, words[1]), &why)) return NULL;
    return text("could not %s '%s' (%s)", service ? "declare the service in" : "grant", words[1], why);
  }
  if (!strcmp(verb, "home") && n == 1) { home_begin(); return NULL; }
  if (!strcmp(verb, "home") && n == 2 && !strcmp(words[1], "make")) return home_make();
  /* (A suspended session renamed: Configure's Checkpointing asks. session.c) */
  if (!strcmp(verb, "session") && n == 4 && !strcmp(words[1], "rename")) return session_rename(words[2], words[3]);
  if (!strcmp(verb, "session") && n == 3 && !strcmp(words[1], "delete")) return session_delete(words[2]);
  /* (A checkpoint now, if anything has been done since the last: by hand, or from a scheduled task.) */
  if (!strcmp(verb, "session") && (n == 2 || n == 3) && !strcmp(words[1], "checkpoint")) return session_checkpoint(n == 3 ? words[2] : NULL);
  if (!strcmp(verb, "profile")) return profile_command(words + 1, n - 1, out);
  if (!strcmp(verb, "backdrop")) return backdrop_command(words + 1, n - 1, out);
  if (!strcmp(verb, "pin") && (n == 2 || n == 4)) {
    char *end1 = NULL, *end2 = NULL;
    long x = n == 4 ? strtol(words[2], &end1, 10) : 0, y = n == 4 ? strtol(words[3], &end2, 10) : 0;
    if (n == 4 && (!*words[2] || *end1 || !*words[3] || *end2 || x < -100000 || x > 100000 || y < -100000 || y > 100000)) return "a place on the pinboard is two whole numbers, x and y";
    return pin_command(words[1], n == 4, (int)x, (int)y);
  }
  if (!strcmp(verb, "unpin") && n == 2) return unpin_command(words[1]);
  if (!strcmp(verb, "pins") && n == 1) { pins_list(out); return NULL; }
  if ((!strcmp(verb, "served") && n == 4) || (!strcmp(verb, "unserved") && n == 2)) return served_command(words, n);
  if (!strcmp(verb, "--help") || !strcmp(verb, "help") || !strcmp(verb, "-h")) { buf_add(out, HELP); return NULL; }
  return text("'%s' is not something filer does, or not with %d argument%s: see filer --help", verb, n > 0 ? n - 1 : 0, n == 2 ? "" : "s");
}

/* ---- !Boot ----------------------------------------------------------------------------------------- */

/* Personalities' applications' !Boot files being read by the personality (below). */
struct foreign_boot { struct foreign_boot *next; uint32_t pid; char *dir, *out; const struct personality *p; };
static struct foreign_boot *foreign_boots;
static void foreign_booted(struct foreign_boot *b);

/* Applications whose !Boot has been run. */
static char **booted;
static int booted_len;

static bool is_booted(const char *dir) {
  for (int i = 0; i < booted_len; i++) if (!strcmp(booted[i], dir)) return true;
  return false;
}

/* !Boot files being run as scripts: each one's process, the application's real path, and the token that says so. */
struct script { struct script *next; uint32_t pid; char *real; char token[33]; };
static struct script *scripts;

void boot_ended(uint32_t pid) {
  home_ended(pid);
  for (struct foreign_boot **at = &foreign_boots; *at; at = &(*at)->next) {
    if ((*at)->pid != pid) continue;
    struct foreign_boot *done = *at;
    *at = done->next;
    foreign_booted(done);
    free(done->dir);
    free(done->out);
    free(done);
    break;
  }
  for (struct script **at = &scripts; *at; at = &(*at)->next) {
    if ((*at)->pid != pid) continue;
    struct script *gone = *at;
    *at = gone->next;
    free(gone->real);
    free(gone);
    return;
  }
}

/* Runs a trusted application's !Boot as the shell script it is. Nothing waits for it: what it
   registers arrives over the socket as it runs, and a console appears if it prints anything. */
static void run_script(const char *real) {
  struct script *s = grab(sizeof *s);
  unsigned char random_[16];
  *s = (struct script){ .real = keep(real) };
  /* (Without a token the script still runs: its trusted commands are then refused.) */
  if (getentropy(random_, sizeof random_) == 0) for (int i = 0; i < 16; i++) snprintf(s->token + 2 * i, 3, "%02x", random_[i]);
  const char *boot = text("%s/!Boot", real);
  const char *argv[] = { "/bin/sh", boot };
  const char *set[][2] = { { "APP", real }, { "FILER_TOKEN", s->token } };
  s->pid = run_with(argv, 2, text("%s !Boot", leaf(real)), HOME, set, 2);
  if (!s->pid) { free(s->real); free(s); return; }
  s->next = scripts;
  scripts = s;
}

/* One command of a !Boot that is acted on here. */
struct line { const char *dir; char *real; char **words; int n; const char *only; };

/* What an application's !Boot asks for, added to `lines`; or the script started, if it is more than the plain form and may be.
   `p`: what a confined personality's boot gave for one of its applications (or the image's build read of it), which
   is held to what the personality may set up: sprites of its own prefix, and a type's run action that starts the
   personality's own program (so confined again); nothing else of it is acted on, and it is never run as a script. */
static void boot_lines(const char *dir, char *script, struct line **lines, int *count_, const struct personality *p) {
  struct line *mine = NULL;
  int n = 0, dropped = 0;
  bool plain = true, privileged = false;
  for (char *line = script, *next; line; line = next) {
    char **words;
    next = strchr(line, '\n');
    if (next) *next++ = 0;
    int got = plain_words(line, dir, &words);
    if (got < 0) { if (p) dropped++; else plain = false; continue; }
    if (got < 2) { plain_free(words, got); continue; }
    if (p && !((!strcmp(words[1], "sprites") && got == 3) || (!strcmp(words[1], "type") && got >= 4 && p->nboot && !strcmp(words[3], p->boot[0])))) {
      dropped++;
      plain_free(words, got);
      continue;
    }
    if (!strcmp(words[1], "service") || !strcmp(words[1], "grant")) privileged = true;
    mine = regrab(mine, (size_t)(n + 1) * sizeof *mine);
    mine[n++] = (struct line){ dir, NULL, words, got, p && *p->sprites ? p->sprites : p ? "-" : NULL };
  }
  if (dropped) say("%s: %d line%s of what %s's boot gave left out (only its own sprites, and run actions that start %s)", dir, dropped, dropped == 1 ? "" : "s", p->name, p->nboot ? p->boot[0] : "its program");
  const char *real = !plain || privileged ? trusted(dir) : NULL;
  if (!plain && real) {
    /* A script, from a trusted place: the shell runs all of it, so none of it is acted on here. */
    for (int i = 0; i < n; i++) plain_free(mine[i].words, mine[i].n);
    free(mine);
    run_script(real);
    return;
  }
  if (!plain) say("%s/!Boot: only its plain 'filer' lines are acted on (a !Boot is run as a script only for an application in %s)", dir, APPS);
  *lines = regrab(*lines, (size_t)(*count_ + n + 1) * sizeof **lines);
  for (int i = 0; i < n; i++) {
    mine[i].real = real ? keep(real) : NULL;
    (*lines)[(*count_)++] = mine[i];
  }
  free(mine);
}

/* How /home stands has changed (the read-only option system.home, which CloudFS keeps: "<provider> <state>
   <pending>"): when it becomes the user's storage (Dropbox, a folder of the computer), their own /home/!Boot is acted
   on, once for each connection (home.c; Configure's Storage section connects it). */
void desk_home_changed(void) {
  static bool homed;
  static char was[64];
  char provider[32] = "", state[32] = "";
  int said = sscanf(option("system.home"), "%31s %31s", provider, state);
  /* (Pins to files there are shown when they can be reached. Not looked for each time the count of what waits changes.) */
  char *now = text("%s %s", provider, state);
  if (strcmp(was, now)) {
    snprintf(was, sizeof was, "%s", now);
    if (strcmp(state, "connecting")) pins_look();
  }
  if (said < 2 || !strcmp(provider, "memory") || !strcmp(state, "none")) {
    if (homed) home_gone();
    homed = false;
    return;
  }
  if (strcmp(state, "online")) return;
  if (homed) { home_online(); return; }
  homed = true;
  /* (A backdrop picture kept there could not be handed to the page before.) */
  backdrop_supply(NULL);
  home_begin();
}

static void boot_apply(struct line *lines, int count_);

/* A personality's applications: a directory with the run file its manifest names (`app`) and no !Boot of OSSys's. Its
   own !Boot is never run here: the manifest's `boot` words are started, with the application's directory and a file to
   write (the personality reads its !Boot, and converts its sprites into PNG files once, under its sprite prefix), and
   what is written there is plain `filer` lines (sprites, and a type's run action), acted on when it ends as an
   untrusted application's !Boot is. Nothing waits for it: the icons change in the viewer when the sprites come. Not
   while the personality is turned off in Configure ▸ System: such an application then shows as any other, until
   the next session. */

/* The personalities' applications seen, whose sprites are their personality's (sprite_at). */
struct foreign { char *dir; const struct personality *p; };
static struct foreign *foreign_apps;
static int foreign_apps_len;

const struct personality *foreign_app(const char *path) {
  for (int i = 0; i < foreign_apps_len; i++) if (!strcmp(foreign_apps[i].dir, path)) return foreign_apps[i].p;
  return NULL;
}

static void foreign_boot(const char *dir, const struct personality *p) {
  static int made;
  if (access(p->boot[0], X_OK) != 0 || personality_off(p->name)) return;
  if (!foreign_app(dir)) {
    foreign_apps = regrab(foreign_apps, (size_t)(foreign_apps_len + 1) * sizeof *foreign_apps);
    foreign_apps[foreign_apps_len++] = (struct foreign){ keep(dir), p };
  }
  struct foreign_boot *b = grab(sizeof *b);
  /* (Its output's name not to be guessed: /tmp is every confined program's to write, and what is there is read as this application's.) */
  unsigned char r_[8] = { 0 };
  if (getentropy(r_, sizeof r_) != 0) memset(r_, 0, sizeof r_);
  *b = (struct foreign_boot){ .dir = keep(dir), .p = p, .out = keep(text("/tmp/.%s-boot-%d-%d-%02x%02x%02x%02x%02x%02x%02x%02x", p->name, (int)getpid(), ++made, r_[0], r_[1], r_[2], r_[3], r_[4], r_[5], r_[6], r_[7])) };
  const char **argv = ossys_alloc((size_t)(p->nboot + 2) * sizeof *argv);
  for (int i = 0; i < p->nboot; i++) argv[i] = p->boot[i];
  argv[p->nboot] = dir;
  argv[p->nboot + 1] = b->out;
  b->pid = run_with(argv, (uint32_t)p->nboot + 2, text("%s !Boot", leaf(dir)), HOME, NULL, 0);
  if (!b->pid) { free(b->dir); free(b->out); free(b); return; }
  b->next = foreign_boots;
  foreign_boots = b;
}

static void foreign_booted(struct foreign_boot *b) {
  struct buf got = { 0 };
  char chunk_[4096];
  /* (In /tmp, since the personality's program writes it and a confined one reaches no /run: never a link or a pipe put there.) */
  struct stat st;
  int fd = open(b->out, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
  FILE *f = fd >= 0 && fstat(fd, &st) == 0 && S_ISREG(st.st_mode) ? fdopen(fd, "r") : NULL;
  if (!f && fd >= 0) close(fd);
  for (size_t r; f && (r = fread(chunk_, 1, sizeof chunk_, f)) > 0;) buf_addn(&got, chunk_, r);
  if (f) fclose(f);
  unlink(b->out);
  struct line *lines = NULL;
  int count_ = 0;
  if (got.data) boot_lines(b->dir, got.data, &lines, &count_, b->p);
  boot_apply(lines, count_);
  free(got.data);
}

/* What the build read of a directory's personality applications: a file in the directory, a block of plain `filer` lines
   for each application under a line "# <its name>". */
#define PREPARED ".filer-boot"
static const char *prepared_block(const char *text, const char *name) {
  size_t len = strlen(name);
  for (const char *line = text; line && *line; line = strchr(line, '\n') ? strchr(line, '\n') + 1 : NULL) {
    if (line[0] == '#' && line[1] == ' ' && !strncmp(line + 2, name, len) && (line[2 + len] == '\n' || !line[2 + len])) return line[2 + len] ? line + 3 + len : line + 2 + len;
  }
  return NULL;
}

/* Applications are set up before they are seen: every application in a directory whose !Boot has
   not been run has it run now. The files are read together (a fetch each on a first visit), and
   so are the applications' sprites: every `filer sprites` line of the directory is done in one
   call (the Wimp reads the directories at the same time and takes them into the pool in the order
   asked). The other commands are then done one after another in the directory's order, so that
   when two applications claim the same thing the same one always wins. Nothing is started for a
   !Boot of the plain form. */
void boot_apps_in(const char *dir, const struct entries *entries) {
  int n = 0;
  /* (The user's own /home/!Boot is not an application to set up: its !Boot is run when /home connects, home.c.) */
  for (int i = 0; i < entries->len; i++) if (is_app(&entries->items[i]) && !is_booted(join(dir, entries->items[i].name)) && strcmp(join(dir, entries->items[i].name), HOME "/!Boot")) n++;
  if (n == 0) return;
  char **dirs = grab((size_t)n * sizeof *dirs);
  ossys_handle *files = grab((size_t)n * sizeof *files);
  struct buf *texts = grab((size_t)n * sizeof *texts);
  n = 0;
  for (int i = 0; i < entries->len; i++) {
    if (!is_app(&entries->items[i])) continue;
    const char *app = join(dir, entries->items[i].name);
    if (is_booted(app) || !strcmp(app, HOME "/!Boot")) continue;
    dirs[n] = keep(app);
    booted = regrab(booted, (size_t)(booted_len + 1) * sizeof *booted);
    booted[booted_len++] = dirs[n];
    files[n] = 0;
    texts[n++] = (struct buf){ 0 };
  }
  /* (With each !Boot, whether there is the run file that marks a personality's application (its manifest's `app`), in
     the same call, so a directory with none costs no call more.) */
  int np;
  const struct personality *ps = personalities_desk(&np);
  const struct personality **whose = grab((size_t)n * sizeof *whose), **prepared_for = grab((size_t)n * sizeof *prepared_for);
  for (int i = 0; i < n; i++) prepared_for[i] = NULL;
  ossys_together_begin();
  for (int i = 0; i < n; i++) {
    ossys_fs_descriptor_open_at(fs_root, rel(text("%s/!Boot", dirs[i])), OSSYS_FS_OPEN_FLAGS_READ, 0, NULL, NULL);
    for (int j = 0; j < np; j++) if (*ps[j].app && ps[j].nboot) ossys_fs_descriptor_stat_at(fs_root, rel(text("%s/%s", dirs[i], ps[j].app)), NULL, NULL);
  }
  bool sent = ossys_together_send() == 0;
  for (int i = 0; i < n; i++) {
    ossys_fs_stat_t st;
    if (!sent || ossys_fs_descriptor_open_at(fs_root, "", OSSYS_FS_OPEN_FLAGS_READ, 0, &files[i], NULL) != 0) files[i] = 0;
    whose[i] = NULL;
    for (int j = 0; j < np; j++) {
      if (!*ps[j].app || !ps[j].nboot) continue;
      bool there = sent && ossys_fs_descriptor_stat_at(fs_root, "", &st, NULL) == 0;
      if (there && !whose[i]) whose[i] = &ps[j];
    }
  }
  ossys_together_end();
  /* (An application with neither, under the names as written: its marker may be there in another case, !RUN,feb, from
     a system that takes no notice of case. Its directory is listed, once; not the system's own under /apps.) */
  for (int i = 0; i < n; i++) {
    if (whose[i] || files[i] || !strncmp(dirs[i], "/apps/", 6)) continue;
    for (int j = 0; j < np && !whose[i]; j++) if (*ps[j].app && ps[j].nboot && named_any_case(dirs[i], ps[j].app)) whose[i] = &ps[j];
  }
  /* (A personality's applications may have been read when the image was built: the directory's .filer-boot holds what
     each one's boot gives, a block for each, under "# <its name>". Those are set up from it, read once, plain lines as
     any !Boot's; the rest have their personality's boot started.) */
  struct buf prepared = { 0 };
  bool read_prepared = false;
  for (int i = 0; i < n; i++) {
    if (!whose[i] || files[i] || personality_off(whose[i]->name)) continue;
    if (!read_prepared) {
      read_prepared = true;
      FILE *f = fopen(join(dir, PREPARED), "r");
      char chunk_[4096];
      for (size_t r; f && (r = fread(chunk_, 1, sizeof chunk_, f)) > 0;) buf_addn(&prepared, chunk_, r);
      if (f) fclose(f);
    }
    const char *block = prepared.data ? prepared_block(prepared.data, leaf(dirs[i])) : NULL;
    if (!block) { foreign_boot(dirs[i], whose[i]); continue; }
    if (!foreign_app(dirs[i])) {
      foreign_apps = regrab(foreign_apps, (size_t)(foreign_apps_len + 1) * sizeof *foreign_apps);
      foreign_apps[foreign_apps_len++] = (struct foreign){ keep(dirs[i]), whose[i] };
    }
    prepared_for[i] = whose[i];
    const char *end = block[0] == '#' && block[1] == ' ' ? block - 1 : strstr(block, "\n# ");
    buf_addn(&texts[i], block, end ? (size_t)(end + 1 - block) : strlen(block));
  }
  free(prepared.data);
  free(whose);
  /* Each is read to its end, all of them a piece at a time. */
  for (int open_ = 1; open_ > 0;) {
    open_ = 0;
    ossys_together_begin();
    for (int i = 0; i < n; i++) if (files[i]) { ossys_fs_descriptor_read(files[i], 1 << 16, NULL, NULL); open_++; }
    sent = open_ > 0 && ossys_together_send() == 0;
    for (int i = 0; i < n; i++) {
      ossys_bytes got = { NULL, 0 };
      if (!files[i]) continue;
      if (sent && ossys_fs_descriptor_read(files[i], 1 << 16, &got, NULL) == 0 && got.len > 0) { buf_addn(&texts[i], (const char *)got.data, got.len); continue; }
      ossys_drop(files[i]);
      files[i] = 0;
    }
    ossys_together_end();
  }
  struct line *lines = NULL;
  int count_ = 0;
  for (int i = 0; i < n; i++) if (texts[i].data) boot_lines(dirs[i], texts[i].data, &lines, &count_, prepared_for[i]);
  free(prepared_for);
  boot_apply(lines, count_);
  for (int i = 0; i < n; i++) free(texts[i].data);
  free(texts);
  free(files);
  free(dirs);
}

/* The commands of !Boot files, acted on: every `filer sprites` in one call (the Wimp reads the directories at the same
   time and takes them into the pool in the order asked), then the rest one after another, in order, so that when two
   applications claim the same thing the same one always wins. */
static void boot_apply(struct line *lines, int count_) {
  int sprites = 0;
  bool sent;
  ossys_handle out = nowhere();
#define SPRITES(l) (!strcmp((l).words[1], "sprites") && (l).n == 3 && !spaced((l).words[2]))
  ossys_together_begin();
  for (int i = 0; i < count_; i++) if (SPRITES(lines[i])) { ossys_kernel_modules_run_command(modules, text("iconsprites %s%s%s", lines[i].words[2], lines[i].only ? " " : "", lines[i].only ? lines[i].only : ""), out, NULL, NULL); sprites++; }
  sent = sprites > 0 && ossys_together_send() == 0;
  for (int i = 0; i < count_; i++) {
    ossys_kernel_error_t error = OSSYS_KERNEL_ERROR_FAILED;
    if (!SPRITES(lines[i])) continue;
    if (!sent || ossys_kernel_modules_run_command(modules, "", out, NULL, &error) != 0) say("%s/!Boot: the sprites in '%s' could not be loaded (%s)", lines[i].dir, lines[i].words[2], sent ? ossys_kernel_error_name(error) : ossys_error());
  }
  ossys_together_end();
  for (int i = 0; i < count_; i++) {
    struct buf printed = { 0 };
    const char *wrong = SPRITES(lines[i]) ? NULL : filer_do(lines[i].words + 1, lines[i].n - 1, lines[i].real, lines[i].dir, &printed);
    if (wrong) say("%s/!Boot: filer %s: %s", lines[i].dir, lines[i].words[1], wrong);
    free(printed.data);
    plain_free(lines[i].words, lines[i].n);
    free(lines[i].real);
  }
#undef SPRITES
  free(lines);
}

void boot_app(const char *dir) {
  /* (The start's set-up first, so that the applications are set up in the order they always are.) */
  setup_finish();
  struct entry one = { .name = (char *)leaf(dir), .directory = true };
  boot_apps_in(parent(dir), &(struct entries){ &one, 1 });
}

void personalities_start(void) {
  int np;
  const struct personality *ps = personalities_desk(&np);
  for (int i = 0; i < np; i++) {
    /* (Only a whole path: the manifest is the image's, and what it names is read as an application's !Boot of the plain form
       is, which needs no trust: the `filer` lines of any !Boot are acted on, and anything more is not run.) */
    if (*ps[i].start != '/' || *leaf(ps[i].start) != '!' || personality_off(ps[i].name)) continue;
    boot_app(ps[i].start);
  }
}

/* An application's !Boot acted on because the user asked (a double-click on the file): by the same
   rules as when the application is first seen, whether or not it has been already. */
void boot_again(const char *dir) {
  if (!strcmp(dir, HOME "/!Boot")) { home_begin(); return; }
  for (int i = 0; i < booted_len; i++) {
    if (strcmp(booted[i], dir)) continue;
    free(booted[i]);
    booted[i--] = booted[--booted_len];
  }
  boot_app(dir);
}

/* ---- The socket ------------------------------------------------------------------------------------ */

/* Whoever has connected and not yet said what it wants. */
struct client { int fd; char line[LINE_MOST]; size_t len; };
static int listener = -1;
static struct client clients[CLIENTS_MOST];
static int clients_len;

void desk_listen(void) {
  struct sockaddr_un name = { .sun_family = AF_UNIX };
  /* (An abstract name: a zero byte, then the name. It is in no directory, and goes when this program does.) */
  memcpy(name.sun_path + 1, SOCKET, strlen(SOCKET));
  listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (listener >= 0 && (bind(listener, (struct sockaddr *)&name, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(SOCKET))) != 0 || listen(listener, CLIENTS_MOST) != 0)) {
    say("the filer command will not work: %s", strerror(errno));
    close(listener);
    listener = -1;
  }
}

int desk_waits(ossys_handle out[], int most) {
  int n = 0;
  if (listener < 0) return 0;
  for (int i = -1; i < clients_len && n < most; i++) {
    int handle = ossys_fd_handle(i < 0 ? listener : clients[i].fd);
    if (handle >= 0) out[n++] = (ossys_handle)handle;
  }
  return n;
}

static void send_all(int fd, const char *data, size_t len) {
  while (len > 0) {
    ssize_t w = write(fd, data, len);
    if (w <= 0) return;
    data += w;
    len -= (size_t)w;
  }
}

/* A whole line has come: "<token>\t<verb>\t<argument>...". It is done and answered. */
static void answer(int fd, char *line) {
  char *words[64], *token = line, *rest = strchr(line, '\t');
  int n = 0;
  const char *real = NULL;
  struct buf printed = { 0 };
  if (rest) *rest++ = 0;
  for (char *word = rest; word && n < (int)COUNT(words); word = rest) {
    rest = strchr(word, '\t');
    if (rest) *rest++ = 0;
    words[n++] = word;
  }
  for (struct script *s = scripts; s; s = s->next) if (*s->token && !strcmp(s->token, token)) real = s->real;
  struct stat st;
  /* (Anyone but a !Boot being run asks after the start's set-up is done: what it asks may need the tables it fills.) */
  if (!real && !(n >= 2 && (!strcmp(words[0], "open") || !strcmp(words[0], "menu")))) setup_finish();
  /* (Showing a directory, or the menu of an icon that opens one, is done only for whoever asks over
     the socket, as a hand-run !Filer does: a !Boot acted on here is acted on while a directory is
     being shown.) */
  const char *wrong = n == 2 && !strcmp(words[0], "open")
    ? (*words[1] == '/' && stat(words[1], &st) == 0 && S_ISDIR(st.st_mode) ? (view_open(words[1]), NULL) : text("'%s' is not a directory (give its whole path)", words[1]))
    : n == 3 && !strcmp(words[0], "menu") ? (place_menu(bar_name(words[1]), words[2]), NULL)
    : filer_do(words, n, real, real, &printed);
  const char *head = wrong ? text("error %s\n", wrong) : "ok\n";
  send_all(fd, head, strlen(head));
  /* (More than a socket holds unread would wait for a reader that may never read: the tables are far smaller.) */
  if (!wrong && printed.len > 0 && printed.len < 32768) send_all(fd, printed.data, printed.len);
  free(printed.data);
}

void desk_serve(void) {
  struct pollfd fds[CLIENTS_MOST + 1];
  int n = clients_len;
  if (listener < 0) return;
  fds[0] = (struct pollfd){ listener, POLLIN, 0 };
  for (int i = 0; i < n; i++) fds[i + 1] = (struct pollfd){ clients[i].fd, POLLIN, 0 };
  if (poll(fds, (nfds_t)(n + 1), 0) <= 0) return;
  for (int i = n - 1; i >= 0; i--) {
    struct client *c = &clients[i];
    if (!(fds[i + 1].revents & (POLLIN | POLLHUP | POLLERR))) continue;
    ssize_t got = read(c->fd, c->line + c->len, sizeof c->line - 1 - c->len);
    if (got > 0) c->len += (size_t)got;
    c->line[c->len] = 0;
    char *end = strchr(c->line, '\n');
    /* (Not done yet, and more may come.) */
    if (!end && got > 0 && c->len < sizeof c->line - 1) continue;
    if (end) { *end = 0; answer(c->fd, c->line); }
    close(c->fd);
    clients[i] = clients[--clients_len];
  }
  if (fds[0].revents & POLLIN) {
    int fd = accept(listener, NULL, NULL);
    if (fd < 0) return;
    /* (One that connects and says nothing gives way to the next but seven.) */
    if (clients_len == CLIENTS_MOST) { close(clients[0].fd); memmove(&clients[0], &clients[1], (size_t)(--clients_len) * sizeof clients[0]); }
    clients[clients_len].fd = fd;
    clients[clients_len++].len = 0;
  }
}

/* ---- Set run action... ----------------------------------------------------------------------------- */

/* The small window that names a file type and takes what is to run its files: an application
   dropped on it from a viewer (as ROX-Filer's does), or a program typed. */
struct asking { struct asking *next; ossys_handle win; uint32_t id; char ext[16]; };
static struct asking *askings;

void run_action(const char *type) {
  struct asking *a = grab(sizeof *a);
  struct buf now = { 0 };
  int n = 0;
  char **action = type_action(type, &n);
  *a = (struct asking){ 0 };
  if (!type_name(type, a->ext)) { free(a); return; }
  buf_add(&now, "");
  for (int i = 0; i < n; i++) buf_addf(&now, "%s%s", i ? " " : "", action[i]);
  ossys_desktop_control_t c[] = {
    { OSSYS_DESKTOP_CONTROL_KIND_LABEL, "what", text("Files of type '%s' are run by:", a->ext), "", { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_FIELD, "program", "", now.data, { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_LABEL, "how", "Drop an application here, or type a program.", "", { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "Cancel", "Cancel", "", { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "Set", "Set", "", { NULL, 0 } },
  };
  bool made = ossys_desktop_wimp_create_form(ossys_wimp(), "Set run action", (ossys_desktop_control_list_t){ c, COUNT(c) }, &a->win, NULL) == 0;
  free(now.data);
  if (!made) { free(a); return; }
  ossys_desktop_window_id(a->win, &a->id);
  a->next = askings;
  askings = a;
}

static void asking_free(struct asking *gone, bool close_) {
  for (struct asking **at = &askings; *at; at = &(*at)->next) if (*at == gone) { *at = gone->next; break; }
  if (close_) ossys_desktop_window_close(gone->win);
  ossys_drop(gone->win);
  free(gone);
}

void desk_closed(uint32_t id) {
  for (struct asking *a = askings; a; a = a->next) if (a->id == id) { asking_free(a, false); return; }
}

bool desk_handle(const event_t *e) {
  struct asking *a = askings;
  while (a && a->id != e->target) a = a->next;
  if (!a) return false;
  if (e->kind == EVENT(ITEM_DROP)) {
    /* An application is named by what runs it; anything else dropped is taken to be the program itself. */
    char *path = keep(e->text);
    struct stat st;
    path[strcspn(path, "\n")] = 0;
    const char *runs = *path == '/' && stat(path, &st) == 0 ? (S_ISDIR(st.st_mode) ? (*leaf(path) == '!' ? run_file(path) : NULL) : path) : NULL;
    if (runs) {
      char *program = keep(runs);
      type_set(a->ext, &program, 1);
      free(program);
      asking_free(a, true);
    } else if (strncmp(path, "save:", 5)) message(text("'%s' is not an application or a program.", leaf(path)));
    free(path);
  } else if (e->kind == EVENT(FORM_BUTTON)) {
    ossys_string_string_tuple_list_t values = { NULL, 0 };
    if (strcmp(e->text, "Cancel") && ossys_desktop_window_get_values(a->win, &values) == 0) {
      /* Set, or Return in the field: the words typed are the program and its arguments; none takes the action away. */
      char *typed = keep(""), *words[32], *rest;
      int n = 0;
      for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, "program")) { free(typed); typed = keep(values.items[i].f1); }
      for (char *word = strtok_r(typed, " \t\r\n", &rest); word && n < (int)COUNT(words); word = strtok_r(NULL, " \t\r\n", &rest)) words[n++] = word;
      if (n > 0) type_set(a->ext, words, n); else type_unset(a->ext);
      free(typed);
    }
    asking_free(a, true);
  } else return false;
  return true;
}
