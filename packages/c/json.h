/* What templates.c and toolbox.c share, not for programs (but the system's own built beside them, the Filer and Tasks,
   which read the personalities' manifests with it): a little JSON reader (objects keep their keys' order), and a
   window made from a template's body. */
#ifndef OSSYS_JSON_H
#define OSSYS_JSON_H
#include <stdbool.h>
#include "ossys/templates.h"

typedef enum { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ } jtype;
typedef struct jnode {
  jtype type;
  double num;
  char *str;
  unsigned n;
  char **keys;          /* for an object */
  struct jnode **items; /* for an array or an object */
} jnode;

jnode *jparse(const char *text, int *at);
void jfree(jnode *j);
jnode *jget(const jnode *j, const char *key);
const char *jstr(const jnode *j, const char *key, const char *or);
int jint(const jnode *j, const char *key);
bool jbool(const jnode *j, const char *key, bool or);
const char *jtext(const jnode *v, char *room);
int jset(jnode *j, const char *key, const char *value);
char *jread_file(const char *path);
/* Sets what ossys_templates_error() says. */
void jwhy(const char *text);

ossys_template_window *ossys__template_from(const jnode *body, const char *name, const char *title, const ossys_template_place_t *place);
const jnode *ossys__template_body(const ossys_template_window *w);
const jnode *ossys__templates_windows(const ossys_templates *t);

#endif
