/* Window templates (ossys/templates.h): a little JSON reader, and a template's
   window as create-form-with's placed controls. The Toolbox (toolbox.c) shares both (json.h). */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ossys/templates.h"
#include "json.h"

/* ---- JSON: just what a Templates or Res file needs (objects keep their keys' order) ---- */

static _Thread_local char why[160];

void jfree(jnode *j) {
  if (!j) return;
  for (unsigned i = 0; i < j->n; i++) { jfree(j->items[i]); if (j->keys) free(j->keys[i]); }
  free(j->items);
  free(j->keys);
  free(j->str);
  free(j);
}

typedef struct { const char *at; int depth; } reader;

static void skip(reader *r) { while (*r->at == ' ' || *r->at == '\t' || *r->at == '\n' || *r->at == '\r') r->at++; }

static void put_utf8(char **o, unsigned c) {
  if (c < 0x80) *(*o)++ = (char)c;
  else if (c < 0x800) { *(*o)++ = (char)(0xc0 | c >> 6); *(*o)++ = (char)(0x80 | (c & 63)); }
  else if (c < 0x10000) { *(*o)++ = (char)(0xe0 | c >> 12); *(*o)++ = (char)(0x80 | ((c >> 6) & 63)); *(*o)++ = (char)(0x80 | (c & 63)); }
  else { *(*o)++ = (char)(0xf0 | c >> 18); *(*o)++ = (char)(0x80 | ((c >> 12) & 63)); *(*o)++ = (char)(0x80 | ((c >> 6) & 63)); *(*o)++ = (char)(0x80 | (c & 63)); }
}

static unsigned hex4(const char *s) {
  unsigned v = 0;
  for (int i = 0; i < 4; i++) {
    char c = s[i];
    v = v * 16 + (unsigned)(c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : 0);
  }
  return v;
}

static char *jstring(reader *r) {
  const char *s = ++r->at;
  size_t len = 0;
  while (s[len] && s[len] != '"') { if (s[len] == '\\' && s[len + 1]) len++; len++; }
  if (s[len] != '"') return NULL;
  char *out = malloc(len * 2 + 1), *o = out;
  if (!out) return NULL;
  for (const char *p = s; p < s + len; p++) {
    if (*p != '\\') { *o++ = *p; continue; }
    switch (*++p) {
      case 'n': *o++ = '\n'; break;
      case 't': *o++ = '\t'; break;
      case 'r': *o++ = '\r'; break;
      case 'b': *o++ = '\b'; break;
      case 'f': *o++ = '\f'; break;
      case 'u': {
        if (p + 4 >= s + len) { free(out); return NULL; }
        unsigned c = hex4(p + 1);
        p += 4;
        if (c >= 0xd800 && c < 0xdc00 && p + 6 < s + len && p[1] == '\\' && p[2] == 'u') { c = 0x10000 + ((c - 0xd800) << 10) + (hex4(p + 3) - 0xdc00); p += 6; }
        put_utf8(&o, c);
        break;
      }
      default: *o++ = *p;
    }
  }
  *o = 0;
  r->at = s + len + 1;
  return out;
}

static jnode *jvalue(reader *r);

static int jadd(jnode *j, char *key, jnode *item) {
  jnode **items = realloc(j->items, (j->n + 1) * sizeof *items);
  if (!items) return -1;
  j->items = items;
  if (j->type == J_OBJ) {
    char **keys = realloc(j->keys, (j->n + 1) * sizeof *keys);
    if (!keys) return -1;
    j->keys = keys;
    keys[j->n] = key;
  }
  items[j->n++] = item;
  return 0;
}

static jnode *jvalue(reader *r) {
  skip(r);
  if (++r->depth > 64) return NULL;
  jnode *j = calloc(1, sizeof *j);
  if (!j) return NULL;
  char c = *r->at;
  if (c == '{' || c == '[') {
    j->type = c == '{' ? J_OBJ : J_ARR;
    char end = c == '{' ? '}' : ']';
    r->at++;
    skip(r);
    if (*r->at == end) { r->at++; r->depth--; return j; }
    for (;;) {
      char *key = NULL;
      skip(r);
      if (j->type == J_OBJ) {
        if (*r->at != '"' || !(key = jstring(r))) goto bad;
        skip(r);
        if (*r->at++ != ':') { free(key); goto bad; }
      }
      jnode *item = jvalue(r);
      if (!item || jadd(j, key, item) != 0) { free(key); jfree(item); goto bad; }
      skip(r);
      if (*r->at == ',') { r->at++; continue; }
      if (*r->at++ == end) break;
      goto bad;
    }
  } else if (c == '"') {
    j->type = J_STR;
    if (!(j->str = jstring(r))) goto bad;
  } else if (!strncmp(r->at, "true", 4) || !strncmp(r->at, "false", 5)) {
    j->type = J_BOOL;
    j->num = c == 't';
    r->at += c == 't' ? 4 : 5;
  } else if (!strncmp(r->at, "null", 4)) {
    r->at += 4;
  } else {
    char *end;
    j->type = J_NUM;
    j->num = strtod(r->at, &end);
    if (end == r->at) goto bad;
    r->at = end;
  }
  r->depth--;
  return j;
bad:
  jfree(j);
  return NULL;
}

jnode *jget(const jnode *j, const char *key) {
  if (!j || j->type != J_OBJ) return NULL;
  for (unsigned i = 0; i < j->n; i++) if (!strcmp(j->keys[i], key)) return j->items[i];
  return NULL;
}
/* (A string where a number or a flag is wanted is read as one: the Toolbox sets properties as text.) */
const char *jstr(const jnode *j, const char *key, const char *or) { const jnode *v = jget(j, key); return v && v->type == J_STR ? v->str : or; }
int jint(const jnode *j, const char *key) { const jnode *v = jget(j, key); return v && v->type == J_NUM ? (int)v->num : v && v->type == J_STR ? atoi(v->str) : 0; }
bool jbool(const jnode *j, const char *key, bool or) {
  const jnode *v = jget(j, key);
  if (v && v->type == J_STR) return !strcmp(v->str, "on") || !strcmp(v->str, "true") || !strcmp(v->str, "yes");
  return v && v->type == J_BOOL ? v->num != 0 : or;
}
/* A value as text: a string as it is, a number as %g, a flag as on or off ("" for none); `room` 32 at least. */
const char *jtext(const jnode *v, char *room) {
  if (!v) return "";
  if (v->type == J_STR) return v->str;
  if (v->type == J_NUM) { snprintf(room, 32, "%g", v->num); return room; }
  if (v->type == J_BOOL) return v->num ? "on" : "off";
  return "";
}
/* Sets an object's key to a string (made if it is not there). */
int jset(jnode *j, const char *key, const char *value) {
  if (!j || j->type != J_OBJ) return -1;
  char *text = strdup(value ? value : "");
  if (!text) return -1;
  jnode *v = jget(j, key);
  if (!v) {
    char *name = strdup(key);
    v = calloc(1, sizeof *v);
    if (!name || !v || jadd(j, name, v) != 0) { free(name); free(v); free(text); return -1; }
  }
  for (unsigned i = 0; i < v->n; i++) { jfree(v->items[i]); if (v->keys) free(v->keys[i]); }
  free(v->items); free(v->keys); free(v->str);
  *v = (jnode){ .type = J_STR, .str = text };
  return 0;
}
jnode *jparse(const char *text, int *at) {
  reader r = { text, 0 };
  jnode *root = jvalue(&r);
  if (at) *at = (int)(r.at - text);
  return root;
}
char *jread_file(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) { snprintf(why, sizeof why, "%s: %s", path, strerror(errno)); return NULL; }
  size_t size = 0, room = 4096;
  char *text = malloc(room);
  for (size_t got; text && (got = fread(text + size, 1, room - size - 1, f)) > 0;) {
    size += got;
    if (size + 1 == room) { char *more = realloc(text, room *= 2); if (!more) { free(text); text = NULL; } else text = more; }
  }
  fclose(f);
  if (!text) { snprintf(why, sizeof why, "out of memory"); return NULL; }
  text[size] = 0;
  return text;
}
void jwhy(const char *text) { snprintf(why, sizeof why, "%s", text); }

/* ---- Templates ---- */

struct ossys_templates { jnode *root; const jnode *windows; };

struct ossys_template_window {
  ossys_handle window;
  uint32_t id;
  ossys_desktop_placed_control_t *controls;
  unsigned count;
  char **values;   /* each control's value as last set by the program (malloc'd) */
  ossys_desktop_form_options_t options;
  ossys_desktop_control_validation_t *rules;   /* what may be typed into each gadget that says */
  const jnode *body;
  char *name;      /* the template's name (malloc'd) */
  char *why;       /* the last check's message (malloc'd) */
  char *typed;     /* the last text-edited event's text, split into gadget and text (malloc'd) */
  ossys_template_window *next;
};

static ossys_template_window *open_windows;

const char *ossys_templates_error(void) { return why; }

ossys_templates *ossys_templates_parse(const char *text) {
  int at = 0;
  jnode *root = jparse(text, &at);
  if (!root) { snprintf(why, sizeof why, "not JSON (near character %d)", at); return NULL; }
  if (strcmp(jstr(root, "format", ""), "ossys-templates") != 0 || !jget(root, "windows") || jget(root, "windows")->type != J_OBJ) {
    snprintf(why, sizeof why, "not a templates file");
    jfree(root);
    return NULL;
  }
  ossys_templates *t = malloc(sizeof *t);
  if (!t) { jfree(root); return NULL; }
  t->root = root;
  t->windows = jget(root, "windows");
  return t;
}

ossys_templates *ossys_templates_load(const char *path) {
  char *text = jread_file(path);
  if (!text) return NULL;
  ossys_templates *t = ossys_templates_parse(text);
  free(text);
  return t;
}

void ossys_templates_free(ossys_templates *t) {
  if (!t) return;
  jfree(t->root);
  free(t);
}

const char *ossys_templates_name(const ossys_templates *t, unsigned n) { return n < t->windows->n ? t->windows->keys[n] : NULL; }
const jnode *ossys__templates_windows(const ossys_templates *t) { return t->windows; }

/* A gadget's type as the file names it, and the control kind the desktop knows it by. */
static const struct { const char *type; ossys_desktop_control_kind_t kind; } KINDS[] = {
  { "label", OSSYS_DESKTOP_CONTROL_KIND_LABEL }, { "heading", OSSYS_DESKTOP_CONTROL_KIND_HEADING },
  { "button", OSSYS_DESKTOP_CONTROL_KIND_BUTTON }, { "option", OSSYS_DESKTOP_CONTROL_KIND_TICK },
  { "radio", OSSYS_DESKTOP_CONTROL_KIND_RADIO }, { "field", OSSYS_DESKTOP_CONTROL_KIND_FIELD },
  { "number", OSSYS_DESKTOP_CONTROL_KIND_NUMBER }, { "popup", OSSYS_DESKTOP_CONTROL_KIND_CHOICE },
  { "display", OSSYS_DESKTOP_CONTROL_KIND_DISPLAY }, { "labelbox", OSSYS_DESKTOP_CONTROL_KIND_LABEL_BOX },
  { "sprite", OSSYS_DESKTOP_CONTROL_KIND_SPRITE }, { "slider", OSSYS_DESKTOP_CONTROL_KIND_SLIDER },
};

static char *copy(const char *s) { return strdup(s ? s : ""); }

ossys_template_window *ossys_template_create(ossys_templates *t, const char *name, const char *title) {
  return ossys_template_create_at(t, name, title, NULL);
}

ossys_template_window *ossys_template_create_at(ossys_templates *t, const char *name, const char *title, const ossys_template_place_t *place) {
  const jnode *body = jget(t->windows, name);
  if (!body || body->type != J_OBJ) { snprintf(why, sizeof why, "no window '%s' in the templates", name); return NULL; }
  return ossys__template_from(body, name, title, place);
}

ossys_template_window *ossys__template_from(const jnode *body, const char *name, const char *title, const ossys_template_place_t *place) {
  const jnode *gadgets = jget(body, "gadgets");
  unsigned count = gadgets && gadgets->type == J_ARR ? gadgets->n : 0;
  bool absolute = !strcmp(jstr(body, "layout", "auto"), "absolute");
  ossys_template_window *w = calloc(1, sizeof *w);
  if (!w) return NULL;
  w->controls = calloc(count ? count : 1, sizeof *w->controls);
  w->values = calloc(count ? count : 1, sizeof *w->values);
  w->count = count;
  w->body = body;
  w->name = copy(name);
  w->rules = calloc(count ? count : 1, sizeof *w->rules);
  unsigned rules = 0;
  for (unsigned i = 0; i < count; i++) {
    const jnode *g = gadgets->items[i];
    ossys_desktop_placed_control_t *p = &w->controls[i];
    const char *type = jstr(g, "type", "");
    unsigned k = 0;
    while (k < sizeof KINDS / sizeof KINDS[0] && strcmp(KINDS[k].type, type)) k++;
    if (k == sizeof KINDS / sizeof KINDS[0]) { snprintf(why, sizeof why, "gadget '%s': no such type '%s'", jstr(g, "name", "?"), type); ossys_template_close(w); return NULL; }
    const jnode *value = jget(g, "value");
    char number[32];
    if (value && value->type == J_NUM) snprintf(number, sizeof number, "%g", value->num);
    w->values[i] = copy(value && value->type == J_STR ? value->str : value && value->type == J_NUM ? number : value && value->type == J_BOOL ? (value->num ? "on" : "off") : "");
    const jnode *options = jget(g, "options");
    unsigned n = options && options->type == J_ARR ? options->n : 0;
    const char **list = calloc(n ? n : 1, sizeof *list);
    for (unsigned o = 0; o < n; o++) list[o] = options->items[o]->type == J_STR ? options->items[o]->str : "";
    p->control = (ossys_desktop_control_t){ .kind = KINDS[k].kind, .name = jstr(g, "name", ""), .label = jstr(g, "text", ""), .value = w->values[i], .options = { list, n } };
    p->x = jint(g, "x");
    p->y = jint(g, "y");
    p->width = absolute ? jint(g, "width") : jint(g, "span");
    p->height = jint(g, "height");
    p->next_to = !absolute && jbool(g, "join", false);
    p->group = jstr(g, "group", "");
    p->help = jstr(g, "help", "");
    /* What may be typed into it (desktop 0.24.0): the page keeps to its allowed characters and length. */
    const jnode *v = jget(g, "validation");
    if (v && v->type == J_OBJ && (*jstr(v, "allow", "") || jint(v, "length") > 0))
      w->rules[rules++] = (ossys_desktop_control_validation_t){ .name = jstr(g, "name", ""), .allow = jstr(v, "allow", ""), .most = (uint32_t)(jint(v, "length") > 0 ? jint(v, "length") : 0) };
  }
  const jnode *flags = jget(body, "flags");
  w->options = (ossys_desktop_form_options_t){ .absolute = absolute, .width = absolute ? (uint32_t)jint(body, "width") : 0,
    .height = absolute ? (uint32_t)jint(body, "height") : 0, .closable = jbool(flags, "closable", true) };
  if (rules) w->options.validation = (ossys_desktop_control_validation_list_option_t){ true, { w->rules, rules } };
  /* Where it opens: beside a window, at a place given, or where the template says. */
  const jnode *x = jget(body, "x"), *y = jget(body, "y");
  if (place && place->beside) w->options.beside = (ossys_u32_option_t){ true, place->beside };
  else if (place && place->at) { w->options.x = (ossys_s32_option_t){ true, place->x }; w->options.y = (ossys_s32_option_t){ true, place->y }; }
  else if (x && x->type == J_NUM && y && y->type == J_NUM) { w->options.x = (ossys_s32_option_t){ true, (int32_t)x->num }; w->options.y = (ossys_s32_option_t){ true, (int32_t)y->num }; }
  ossys_desktop_error_t error;
  if (ossys_desktop_wimp_create_form_with(ossys_wimp(), title ? title : jstr(body, "title", name),
        (ossys_desktop_placed_control_list_t){ w->controls, count }, w->options, &w->window, &error) != 0) {
    snprintf(why, sizeof why, "no window: %s", ossys_error());
    w->window = 0;
    ossys_template_close(w);
    return NULL;
  }
  ossys_desktop_window_id(w->window, &w->id);
  const char *help = jstr(body, "help", "");
  if (*help) ossys_desktop_window_set_help(w->window, help);
  if (jbool(flags, "ask-close", false)) ossys_desktop_window_set_ask_close(w->window, true);
  w->next = open_windows;
  open_windows = w;
  return w;
}

ossys_handle ossys_template_handle(const ossys_template_window *w) { return w->window; }
uint32_t ossys_template_id(const ossys_template_window *w) { return w->id; }
const char *ossys_template_name(const ossys_template_window *w) { return w->name; }
const jnode *ossys__template_body(const ossys_template_window *w) { return w->body; }

/* ---- Validation: what a gadget's value must keep to ---- */

static bool allowed(const char *allow, const char *value) {
  for (const unsigned char *c = (const unsigned char *)value; *c; c++) {
    bool ok = false;
    for (const unsigned char *a = (const unsigned char *)allow; *a && !ok; a++) {
      if (a[1] == '-' && a[2]) { ok = *c >= (a[0] < a[2] ? a[0] : a[2]) && *c <= (a[0] < a[2] ? a[2] : a[0]); a += 2; }
      else ok = *c == *a;
    }
    if (!ok) return false;
  }
  return true;
}

/* Why `value` does not keep to the gadget's validation (NULL if it does), in `out`. */
static const char *check_gadget(const jnode *g, const char *value, char *out, size_t room) {
  const jnode *v = jget(g, "validation");
  if (!v || v->type != J_OBJ) return NULL;
  const jnode *lo = jget(v, "min"), *hi = jget(v, "max");
  bool has_lo = lo && lo->type == J_NUM, has_hi = hi && hi->type == J_NUM, bad = false, empty = true;
  for (const char *c = value; *c; c++) if (*c != ' ' && *c != '\t') empty = false;
  char what[96] = "given";
  if (has_lo && has_hi) snprintf(what, sizeof what, "a number from %g to %g", lo->num, hi->num);
  else if (has_lo) snprintf(what, sizeof what, "a number of at least %g", lo->num);
  else if (has_hi) snprintf(what, sizeof what, "a number of at most %g", hi->num);
  if (empty) bad = jbool(v, "required", false);
  else {
    const char *allow = jstr(v, "allow", "");
    if (*allow && !allowed(allow, value)) { bad = true; if (!has_lo && !has_hi) snprintf(what, sizeof what, "made of the characters %s", allow); }
    if (jint(v, "length") > 0 && (int)strlen(value) > jint(v, "length")) { bad = true; if (!has_lo && !has_hi) snprintf(what, sizeof what, "at most %d characters long", jint(v, "length")); }
    if (has_lo || has_hi) {
      char *end;
      double n = strtod(value, &end);
      while (*end == ' ') end++;
      if (*end || (has_lo && n < lo->num) || (has_hi && n > hi->num)) bad = true;
      if (has_lo && has_hi && lo->num == (int)lo->num && hi->num == (int)hi->num && n != (int)n) bad = true;
    }
  }
  if (!bad) return NULL;
  const char *message = jstr(v, "message", "");
  if (*message) snprintf(out, room, "%s", message);
  else {
    const char *label = jstr(g, "text", "");
    snprintf(out, room, "%s must be %s.", *label ? label : jstr(g, "name", ""), what);
  }
  return out;
}

const char *ossys_template_check(ossys_template_window *w, const char **gadget) {
  const jnode *gadgets = jget(w->body, "gadgets");
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  ossys_desktop_window_get_values(w->window, &values);
  for (unsigned i = 0; gadgets && gadgets->type == J_ARR && i < gadgets->n; i++) {
    const jnode *g = gadgets->items[i];
    const char *name = jstr(g, "name", ""), *value = "";
    for (uint32_t k = 0; k < values.len; k++) if (!strcmp(values.items[k].f0, name)) value = values.items[k].f1;
    char out[256];
    if (check_gadget(g, value, out, sizeof out)) {
      free(w->why);
      w->why = strdup(out);
      if (gadget) *gadget = name;
      return w->why;
    }
  }
  return NULL;
}

const char *ossys_template_get(ossys_template_window *w, const char *gadget) {
  ossys_string_string_tuple_list_t values;
  if (ossys_desktop_window_get_values(w->window, &values) == 0)
    for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, gadget)) return values.items[i].f1;
  return "";
}

int ossys_template_set(ossys_template_window *w, const char *gadget, const char *value) {
  unsigned found = w->count;
  for (unsigned i = 0; i < w->count; i++) if (!strcmp(w->controls[i].control.name, gadget)) found = i;
  if (found == w->count) return -1;
  char *kept = copy(value);
  if (!kept) return -1;
  free(w->values[found]);
  w->controls[found].control.value = w->values[found] = kept;
  /* Only this gadget changes (desktop 0.23): the others keep what the user has left in them. */
  return ossys_desktop_window_update_controls(w->window, (ossys_desktop_control_list_t){ &w->controls[found].control, 1 });
}

void ossys_template_close(ossys_template_window *w) {
  if (!w) return;
  for (ossys_template_window **at = &open_windows; *at; at = &(*at)->next) if (*at == w) { *at = w->next; break; }
  if (w->window) ossys_drop(w->window);
  for (unsigned i = 0; i < w->count; i++) { free(w->values[i]); free((void *)w->controls[i].control.options.items); }
  free(w->values);
  free(w->controls);
  free(w->rules);
  free(w->name);
  free(w->why);
  free(w->typed);
  free(w);
}

bool ossys_template_event(const ossys_desktop_event_t *e, ossys_template_event_t *out) {
  ossys_template_window *w = open_windows;
  while (w && w->id != e->target) w = w->next;
  if (!w) return false;
  *out = (ossys_template_event_t){ .window = w, .gadget = "", .value = "" };
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON: out->kind = OSSYS_TEMPLATE_CLICKED; out->gadget = e->text; return true;
    case OSSYS_DESKTOP_EVENT_KIND_FORM_CHANGED: out->kind = OSSYS_TEMPLATE_CHANGED; out->gadget = e->text; out->value = ossys_template_get(w, e->text); return true;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED: out->kind = OSSYS_TEMPLATE_CLOSED; return true;
    case OSSYS_DESKTOP_EVENT_KIND_CONTROLS_EDITED: {
      if (e->index != 3) { out->kind = OSSYS_TEMPLATE_EDITED; out->value = e->text; return true; }
      /* A gadget's text edited in place (desktop 0.22): "name<tab>text", kept split until the next. */
      char *typed = strdup(e->text);
      if (!typed) return false;
      free(w->typed);
      w->typed = typed;
      char *tab = strchr(typed, '\t');
      if (tab) *tab = 0;
      out->kind = OSSYS_TEMPLATE_TEXT;
      out->gadget = typed;
      out->value = tab ? tab + 1 : "";
      return true;
    }
    default: return false;
  }
}
