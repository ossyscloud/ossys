/* cron.h: the crontab's syntax and times, shared by the cron service (crond.c) and crontab (crontab.c).
   Configure's Scheduled tasks section reads the same file in Python (!Configure/cron.py) and
   keeps to these rules.

   The crontab is $HOME/.config/cron/crontab, one user's (OSSys has one user a session). Its lines:
     - blank lines and comments (a line whose first character, after spaces, is #);
     - NAME=value: a variable for the jobs (SHELL, PATH, ..., and CRON_TZ: the zone the times are in, a POSIX rule);
     - a job: five fields (minute 0-59, hour 0-23, day of the month 1-31, month 1-12 or jan-dec, day of the week 0-7
       or sun-sat, 0 and 7 both Sunday), each "*" or a list of numbers and ranges with an optional step ("1,15-20",
       "*\/5", "8-18/2"), then the command; or one of @reboot, @hourly, @daily (@midnight), @weekly, @monthly,
       @yearly (@annually) in place of the fields. A day is matched as cron has always done: when both day fields
       are restricted, either matching will do; otherwise both must. In the command an unescaped % ends the command,
       and what follows is its standard input, each further % a new line.
   Two kinds of comment mean something here, and nothing to any other cron:
     - "#" followed at once by a job (no space between) is that job turned off;
     - "# run-if-missed" just before a job (on or off) marks it to be run at the next start if its time passed while
       OSSys was not running; only for a job that runs at most once a day.
   A job is known by its key: the FNV-1a hash of its text (from its schedule to its end, as written), in hex. */
#ifndef OSSYS_CRON_H
#define OSSYS_CRON_H

#include <ctype.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define CRON_DIR ".config/cron"
#define CRON_FILE "crontab"
#define CRON_STATE "state"
/* The service's socket (an abstract name): "reload" and "run <key>", one line, answered by one line. */
#define CRON_SOCKET "ossys-cron"
#define CRON_MARK "run-if-missed"

struct cron_when {
  uint64_t minute;
  uint32_t hour, dom;   /* dom: bits 1 to 31 */
  uint16_t month;       /* bits 0 to 11 */
  uint8_t dow;          /* bits 0 to 6, Sunday 0 */
  bool dom_star, dow_star, reboot;
};

static const char *const CRON_MONTHS[] = { "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec" };
static const char *const CRON_DAYS[] = { "sun", "mon", "tue", "wed", "thu", "fri", "sat" };

static inline uint32_t cron_hash(const char *s, size_t n) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < n; i++) { h ^= (unsigned char)s[i]; h *= 16777619u; }
  return h;
}

/* A number or a name (names only where `names` is given; `base` is the first name's number). -1 if neither. */
static inline int cron_value(const char **p, const char *const *names, int count, int base) {
  const char *s = *p;
  if (isdigit((unsigned char)*s)) {
    int n = 0;
    while (isdigit((unsigned char)*s)) { n = n * 10 + (*s - '0'); if (n > 1000) return -1; s++; }
    *p = s;
    return n;
  }
  if (names && isalpha((unsigned char)s[0]) && isalpha((unsigned char)s[1]) && isalpha((unsigned char)s[2]) && !isalpha((unsigned char)s[3]))
    for (int i = 0; i < count; i++)
      if (!strncasecmp(s, names[i], 3)) { *p = s + 3; return i + base; }
  return -1;
}

/* One field into bits (bit n for value n). Returns 0, or -1 with `why` said. `star` is set when the field is "*". */
static inline int cron_field(const char *text, size_t len, int lo, int hi, const char *const *names, int count, int base, uint64_t *bits, bool *star, const char **why) {
  char buf[128];
  if (len == 0 || len >= sizeof buf) { *why = "a field is too long"; return -1; }
  memcpy(buf, text, len);
  buf[len] = 0;
  *bits = 0;
  *star = !strcmp(buf, "*");
  const char *p = buf;
  for (;;) {
    int a, b, step = 1;
    bool range = true;
    if (*p == '*') { a = lo; b = hi; p++; }
    else {
      range = false;
      if ((a = cron_value(&p, names, count, base)) < 0) { *why = "a value is not a number or a name"; return -1; }
      b = a;
      if (*p == '-') {
        p++;
        if ((b = cron_value(&p, names, count, base)) < 0) { *why = "a range does not end in a number or a name"; return -1; }
        range = true;
      }
    }
    if (*p == '/') {
      p++;
      if (!isdigit((unsigned char)*p) || (step = cron_value(&p, NULL, 0, 0)) <= 0) { *why = "a step is not a number above 0"; return -1; }
      if (!range) b = hi;   /* "5/10": from 5 to the end, as cron has it */
    }
    if (a < lo || b > hi || a > b) { *why = "a value is out of range"; return -1; }
    for (int v = a; v <= b; v += step) *bits |= (uint64_t)1 << v;
    if (*p == ',') { p++; continue; }
    if (*p) { *why = "a field has something cron does not read"; return -1; }
    return 0;
  }
}

static const char *cron_skip(const char *p) { while (*p == ' ' || *p == '\t') p++; return p; }
static const char *cron_word_end(const char *p) { while (*p && *p != ' ' && *p != '\t' && *p != '\n') p++; return p; }

/* A job's line (its schedule and command, leading spaces allowed): 0 and the times and where the command starts,
   or -1 with why it is not one. */
static inline int cron_parse(const char *line, struct cron_when *w, const char **command, const char **why) {
  static const struct { const char *name, *fields; } SPECIAL[] = {
    { "@yearly", "0 0 1 1 *" }, { "@annually", "0 0 1 1 *" }, { "@monthly", "0 0 1 * *" }, { "@weekly", "0 0 * * 0" },
    { "@daily", "0 0 * * *" }, { "@midnight", "0 0 * * *" }, { "@hourly", "0 * * * *" },
  };
  memset(w, 0, sizeof *w);
  const char *p = cron_skip(line);
  if (*p == '@') {
    const char *e = cron_word_end(p);
    size_t n = (size_t)(e - p);
    const char *rest = cron_skip(e);
    if (!*rest || *rest == '\n') { *why = "there is no command"; return -1; }
    if (n == 7 && !strncasecmp(p, "@reboot", 7)) {
      w->reboot = true;
      *command = rest;
      return 0;
    }
    for (size_t i = 0; i < sizeof SPECIAL / sizeof *SPECIAL; i++)
      if (strlen(SPECIAL[i].name) == n && !strncasecmp(p, SPECIAL[i].name, n)) {
        /* (The fields, with a command to make them a line.) */
        const char *c;
        char full[64];
        snprintf(full, sizeof full, "%s x", SPECIAL[i].fields);
        if (cron_parse(full, w, &c, why) < 0) return -1;
        *command = rest;
        return 0;
      }
    *why = "an @ word cron does not know";
    return -1;
  }
  const char *f[5];
  size_t n[5];
  for (int i = 0; i < 5; i++) {
    p = cron_skip(p);
    if (!*p || *p == '\n') { *why = i ? "fewer than five time fields" : "an empty line"; return -1; }
    f[i] = p;
    p = cron_word_end(p);
    n[i] = (size_t)(p - f[i]);
  }
  p = cron_skip(p);
  if (!*p || *p == '\n') { *why = "there is no command"; return -1; }
  uint64_t bits;
  bool star, s2;
  if (cron_field(f[0], n[0], 0, 59, NULL, 0, 0, &w->minute, &star, why) < 0) return -1;
  if (cron_field(f[1], n[1], 0, 23, NULL, 0, 0, &bits, &star, why) < 0) return -1;
  w->hour = (uint32_t)bits;
  if (cron_field(f[2], n[2], 1, 31, NULL, 0, 0, &bits, &w->dom_star, why) < 0) return -1;
  w->dom = (uint32_t)bits;
  if (cron_field(f[3], n[3], 1, 12, CRON_MONTHS, 12, 1, &bits, &star, why) < 0) return -1;
  w->month = (uint16_t)(bits >> 1);
  if (cron_field(f[4], n[4], 0, 7, CRON_DAYS, 7, 0, &bits, &s2, why) < 0) return -1;
  w->dow_star = s2;
  if (bits & 0x80) bits |= 1;
  w->dow = (uint8_t)(bits & 0x7f);
  *command = p;
  return 0;
}

/* NAME=value (spaces around = allowed; the value may be quoted): true, with the name and value copied out. */
static inline bool cron_env(const char *line, char *name, size_t nsize, char *value, size_t vsize) {
  const char *p = cron_skip(line);
  const char *s = p;
  if (!isalpha((unsigned char)*p) && *p != '_') return false;
  while (isalnum((unsigned char)*p) || *p == '_') p++;
  size_t n = (size_t)(p - s);
  p = cron_skip(p);
  if (*p != '=' || n >= nsize) return false;
  memcpy(name, s, n);
  name[n] = 0;
  p = cron_skip(p + 1);
  size_t v = strcspn(p, "\n");
  while (v && (p[v - 1] == ' ' || p[v - 1] == '\t' || p[v - 1] == '\r')) v--;
  if (v >= 2 && (p[0] == '"' || p[0] == '\'') && p[v - 1] == p[0]) { p++; v -= 2; }
  if (v >= vsize) v = vsize - 1;
  memcpy(value, p, v);
  value[v] = 0;
  return true;
}

/* A comment that is "# run-if-missed". */
static inline bool cron_is_mark(const char *line) {
  const char *p = cron_skip(line);
  if (*p != '#') return false;
  p = cron_skip(p + 1);
  size_t n = strlen(CRON_MARK);
  if (strncmp(p, CRON_MARK, n)) return false;
  p = cron_skip(p + n);
  return !*p || *p == '\n' || *p == '\r';
}

static inline bool cron_day_ok(const struct cron_when *w, const struct tm *t) {
  bool d = (w->dom >> t->tm_mday) & 1, k = (w->dow >> t->tm_wday) & 1;
  return w->dom_star || w->dow_star ? d && k : d || k;
}

static inline bool cron_matches(const struct cron_when *w, time_t when) {
  struct tm t;
  localtime_r(&when, &t);
  return !w->reboot && ((w->minute >> t.tm_min) & 1) && ((w->hour >> t.tm_hour) & 1) && ((w->month >> t.tm_mon) & 1) && cron_day_ok(w, &t);
}

static inline time_t cron_norm(struct tm *t) {
  t->tm_isdst = -1;
  time_t r = mktime(t);
  localtime_r(&r, t);
  return r;
}

/* The first time after `after` (to the minute) the job is due, or -1 if none within some years. */
static inline time_t cron_next(const struct cron_when *w, time_t after) {
  if (w->reboot || !w->minute || !w->hour || !w->month || (!w->dom && !w->dow)) return -1;
  time_t t = after - (after % 60 + 60) % 60 + 60;
  struct tm tm;
  localtime_r(&t, &tm);
  tm.tm_sec = 0;
  for (int i = 0; i < 20000; i++) {
    if (!((w->month >> tm.tm_mon) & 1)) { tm.tm_mon++; tm.tm_mday = 1; tm.tm_hour = 0; tm.tm_min = 0; cron_norm(&tm); continue; }
    if (!cron_day_ok(w, &tm)) { tm.tm_mday++; tm.tm_hour = 0; tm.tm_min = 0; cron_norm(&tm); continue; }
    if (!((w->hour >> tm.tm_hour) & 1)) { tm.tm_hour++; tm.tm_min = 0; cron_norm(&tm); continue; }
    if (!((w->minute >> tm.tm_min) & 1)) { tm.tm_min++; cron_norm(&tm); continue; }
    struct tm copy = tm;
    time_t r = cron_norm(&copy);
    if (r > after) return r;
    tm.tm_min++;
    cron_norm(&tm);
  }
  return -1;
}

static inline int cron_bits(uint64_t b) { int n = 0; while (b) { n += (int)(b & 1); b >>= 1; } return n; }

/* A job that runs at most once a day: one minute and one hour (so @daily, @weekly, @monthly, @yearly). */
static inline bool cron_daily(const struct cron_when *w) {
  return !w->reboot && cron_bits(w->minute) == 1 && cron_bits(w->hour) == 1;
}

/* For such a job, the last time at or before `before` it was due, or -1 (none in eight years). */
static inline time_t cron_prev(const struct cron_when *w, time_t before) {
  if (!cron_daily(w)) return -1;
  int minute = 0, hour = 0;
  while (!((w->minute >> minute) & 1)) minute++;
  while (!((w->hour >> hour) & 1)) hour++;
  struct tm tm;
  localtime_r(&before, &tm);
  for (int d = 0; d < 366 * 8; d++) {
    struct tm day = tm;
    day.tm_mday -= d;
    day.tm_hour = hour;
    day.tm_min = minute;
    day.tm_sec = 0;
    time_t r = cron_norm(&day);
    if (r <= before && ((w->month >> day.tm_mon) & 1) && cron_day_ok(w, &day) && day.tm_hour == hour) return r;
  }
  return -1;
}

#endif
