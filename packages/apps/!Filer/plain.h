// The plain forms of an application's shell scripts, read without a
// shell: plain.c. Nothing here but the C library, so a test program can take it in whole
// (programs/posix/plaintest.c); packages/modules/src/launch.ts has its twin for the modules, and
// both are held to packages/modules/test/fixtures/plain-run.json.
//
// A word of either form is made of plain characters and of double-quoted strings. Unquoted, none of
// \ ` ' ; | & < > ( ) { } * ? [ ] ~ may appear (nor \ or ` quoted); the only variable is $APP (the
// application's directory), and in a !Run also ${0%/*} (the directory of the script, which is what
// sh makes of it). A "#" starting a word starts a comment.
#ifndef PLAIN_H
#define PLAIN_H
#include <stdbool.h>

/* The words of a line of a !Boot if it is of the plain form: `filer` and its arguments. Returns how
   many (0: a blank line or a comment), or -1 for anything else: something only a shell can make
   sense of. The words are the caller's to free (plain_free). */
int plain_words(const char *line, const char *app, char ***out);
void plain_free(char **words, int n);

/* A !Run of the plain form: a first line "#!/bin/sh", comments and blank lines, and one command
       [NAME=value ...] [exec] /program [word ...] ["$@"]
   whose program is a whole path. `argv` is the program and its words, `rest` whether "$@" ended it
   (the arguments the script was given follow), `set` the assignments ("NAME=value"), which the
   program has in its environment beside APP. It is exactly what sh would have run: an unquoted
   variable whose value sh would split or expand (a space, a tab, a newline, * ? [, or nothing at
   all) makes a script not plain, and so does a carriage return anywhere. */
struct plain_run { char **argv; int argc; bool rest; char **set; int sets; };
/* `script` is the whole file, `path` the script's own path (its $0) and `app` the value of APP. False if it is not of the plain form. */
bool plain_run(const char *script, const char *path, const char *app, struct plain_run *out);
void plain_run_free(struct plain_run *run);

/* /home/!Boot's !Boot and !Run, of the plain form: besides `filer` lines (whose words may also hold
   "$NAME" or "${NAME}" in double quotes, or unquoted where sh would leave the value whole), lines that set the
   environment, as sh would:
       export NAME=value ...   export NAME ...   unset NAME ...   NAME=value ...
   A value is plain characters, double-quoted strings (with $NAME and ${NAME}: any variable, set earlier in the
   script or in the environment the script would have been given, `env` saying what that holds, NULL for unset; APP
   is `app`) and single-quoted strings. NAME=value alone sets a variable of the script's, which reaches the
   environment only if NAME is already exported (as it is when the environment has it), as in sh. The steps are what
   reaches the environment, and the `filer` lines, in order; refusing names (HOME...) is the caller's. Returns how
   many, or -1 for a script that is more than this, which sh must run. */
enum plain_kind { PLAIN_FILER, PLAIN_SET, PLAIN_UNSET };
struct plain_step { enum plain_kind kind; char **words; int n; char *name, *value; };
int plain_boot(const char *script, const char *app, const char *(*env)(const char *name, void *ctx), void *ctx, struct plain_step **out);
void plain_boot_free(struct plain_step *steps, int n);

#endif
