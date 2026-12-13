/* BBC BASIC V programs kept tokenised: listed as LIST lists them, tokenised as BASIC tokenises a line
   typed in (basic.h). Only the C library: nothing here knows of Edit's windows.

   How BASIC V tokenises a line, as RISC OS 5's BASIC does it (each rule checked against it):
   - Its keywords are tried in the order of the table below, the first that matches winning; a keyword
     may be shortened with a full stop ("P." is PRINT). Only capitals: "print" is a name.
   - A word that is no keyword is passed over whole (letters, digits, _ and `), so a keyword inside a
     name is not one; but a name that begins with a keyword is that keyword and the rest ("TOTAL" is TO
     and TAL), unless the keyword is marked COND and a letter, digit, _ or ` follows ("TIMER" is a name,
     "TIME%" is TIME and %).
   - Strings, and the rest of a line after REM, DATA or EDIT, are kept as they are; so is the rest of the
     line after a * at the start of a statement (a command for the operating system).
   - At the start of a statement, TIME, PAGE, PTR, LOMEM and HIMEM are their statement forms (the token
     plus &40), and ELSE first on a line is the ELSE of a multi-line IF (&CC).
   - After GOTO, GOSUB, RESTORE, THEN, ELSE, TRACE and the line commands, and at the start of a line,
     numbers are line numbers, kept as &8D and three bytes, through spaces and commas, until a name, a
     string, a colon, a statement's keyword or any other sign; a number above the last line number stays
     as digits.
   - A name after PROC or FN is kept as it is; hexadecimal after & too, which changes nothing else. */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "basic.h"

/* ---- The keywords ---- */

/* What a keyword does to what follows it. */
enum {
  COND = 1,    /* not a keyword if a letter, digit, _ or ` follows */
  MIDDLE = 2,  /* what follows is in the middle of a statement */
  START = 4,   /* what follows starts a statement */
  LINES = 8,   /* numbers that follow are line numbers */
  REST = 16,   /* the rest of the line is kept as it is */
  PSEUDO = 32, /* a statement form at the start of a statement (the token plus &40) */
};

/* Keywords in the order they are tried: name, token, the group of a two-byte token (&C6 functions,
   &C7 commands, &C8 statements; 0 for one byte), and what it does. */
static const struct keyword { const char *name; uint8_t token, group, does; } KEYWORDS[] = {
  { "AND", 0x80, 0, MIDDLE }, { "ABS", 0x94, 0, 0 }, { "ACS", 0x95, 0, 0 }, { "ADVAL", 0x96, 0, 0 }, { "ASC", 0x97, 0, 0 },
  { "ASN", 0x98, 0, 0 }, { "ATN", 0x99, 0, 0 }, { "AUTO", 0x8F, 0xC7, LINES }, { "APPEND", 0x8E, 0xC7, MIDDLE },
  { "BGET", 0x9A, 0, COND }, { "BPUT", 0xD5, 0, COND | MIDDLE }, { "BEATS", 0x9E, 0xC8, MIDDLE }, { "BEAT", 0x8F, 0xC6, MIDDLE },
  { "COLOUR", 0xFB, 0, MIDDLE }, { "CALL", 0xD6, 0, MIDDLE }, { "CASE", 0x8E, 0xC8, MIDDLE }, { "CHAIN", 0xD7, 0, MIDDLE },
  { "CHR$", 0xBD, 0, 0 }, { "CLEAR", 0xD8, 0, COND }, { "CLOSE", 0xD9, 0, COND | MIDDLE }, { "CLG", 0xDA, 0, COND },
  { "CLS", 0xDB, 0, COND }, { "COS", 0x9B, 0, 0 }, { "COUNT", 0x9C, 0, COND }, { "CIRCLE", 0x8F, 0xC8, MIDDLE },
  { "CRUNCH", 0x90, 0xC7, MIDDLE }, { "COLOR", 0xFB, 0, MIDDLE }, { "DATA", 0xDC, 0, REST }, { "DEG", 0x9D, 0, 0 },
  { "DEF", 0xDD, 0, 0 }, { "DELETE", 0x91, 0xC7, LINES }, { "DIV", 0x81, 0, 0 }, { "DIM", 0xDE, 0, MIDDLE },
  { "DRAW", 0xDF, 0, MIDDLE }, { "ENDPROC", 0xE1, 0, COND }, { "EDIT", 0x92, 0xC7, REST }, { "ENDWHILE", 0xCE, 0, COND },
  { "ENDCASE", 0xCB, 0, COND }, { "ENDIF", 0xCD, 0, COND }, { "END", 0xE0, 0, COND }, { "ENVELOPE", 0xE2, 0, MIDDLE },
  { "ELSE", 0x8B, 0, LINES | START }, { "EVAL", 0xA0, 0, 0 }, { "ERL", 0x9E, 0, COND }, { "ERROR", 0x85, 0, START },
  { "EOF", 0xC5, 0, COND }, { "EOR", 0x82, 0, MIDDLE }, { "ERR", 0x9F, 0, COND }, { "EXP", 0xA1, 0, 0 }, { "EXT", 0xA2, 0, COND },
  { "ELLIPSE", 0x9D, 0xC8, MIDDLE }, { "FOR", 0xE3, 0, MIDDLE }, { "FALSE", 0xA3, 0, COND }, { "FILL", 0x90, 0xC8, MIDDLE },
  { "FN", 0xA4, 0, MIDDLE }, { "GOTO", 0xE5, 0, LINES | MIDDLE }, { "GET$", 0xBE, 0, 0 }, { "GET", 0xA5, 0, 0 },
  { "GOSUB", 0xE4, 0, LINES | MIDDLE }, { "GCOL", 0xE6, 0, MIDDLE }, { "HIMEM", 0x93, 0, PSEUDO | COND | MIDDLE },
  { "HELP", 0x93, 0xC7, COND }, { "INPUT", 0xE8, 0, MIDDLE }, { "IF", 0xE7, 0, MIDDLE }, { "INKEY$", 0xBF, 0, 0 },
  { "INKEY", 0xA6, 0, 0 }, { "INT", 0xA8, 0, 0 }, { "INSTR(", 0xA7, 0, 0 }, { "INSTALL", 0x9F, 0xC7, MIDDLE },
  { "LIST", 0x94, 0xC7, LINES }, { "LINE", 0x86, 0, MIDDLE }, { "LOAD", 0x95, 0xC7, MIDDLE },
  { "LOMEM", 0x92, 0, PSEUDO | COND | MIDDLE }, { "LOCAL", 0xEA, 0, MIDDLE }, { "LEFT$(", 0xC0, 0, 0 }, { "LEN", 0xA9, 0, 0 },
  { "LET", 0xE9, 0, START }, { "LOG", 0xAB, 0, 0 }, { "LN", 0xAA, 0, 0 }, { "LIBRARY", 0x9B, 0xC8, MIDDLE },
  { "LVAR", 0x96, 0xC7, COND }, { "MID$(", 0xC1, 0, 0 }, { "MODE", 0xEB, 0, MIDDLE }, { "MOD", 0x83, 0, 0 },
  { "MOVE", 0xEC, 0, MIDDLE }, { "MOUSE", 0x97, 0xC8, MIDDLE }, { "NEXT", 0xED, 0, MIDDLE }, { "NEW", 0x97, 0xC7, COND },
  { "NOT", 0xAC, 0, 0 }, { "OLD", 0x98, 0xC7, COND }, { "ON", 0xEE, 0, MIDDLE }, { "OFF", 0x87, 0, 0 }, { "OF", 0xCA, 0, 0 },
  { "ORIGIN", 0x91, 0xC8, MIDDLE }, { "OR", 0x84, 0, MIDDLE }, { "OPENIN", 0x8E, 0, 0 }, { "OPENOUT", 0xAE, 0, 0 },
  { "OPENUP", 0xAD, 0, 0 }, { "OSCLI", 0xFF, 0, MIDDLE }, { "OTHERWISE", 0x7F, 0, START }, { "OVERLAY", 0xA3, 0xC8, MIDDLE },
  { "PRINT", 0xF1, 0, MIDDLE }, { "PAGE", 0x90, 0, PSEUDO | COND | MIDDLE }, { "PTR", 0x8F, 0, PSEUDO | COND | MIDDLE },
  { "PI", 0xAF, 0, COND }, { "PLOT", 0xF0, 0, MIDDLE }, { "POINT(", 0xB0, 0, 0 }, { "POINT", 0x92, 0xC8, MIDDLE },
  { "PROC", 0xF2, 0, MIDDLE }, { "POS", 0xB1, 0, COND }, { "QUIT", 0x98, 0xC8, MIDDLE }, { "RETURN", 0xF8, 0, COND },
  { "REPEAT", 0xF5, 0, 0 }, { "REPORT", 0xF6, 0, COND }, { "READ", 0xF3, 0, MIDDLE }, { "REM", 0xF4, 0, REST },
  { "RUN", 0xF9, 0, COND }, { "RAD", 0xB2, 0, 0 }, { "RESTORE", 0xF7, 0, LINES | MIDDLE }, { "RIGHT$(", 0xC2, 0, 0 },
  { "RND", 0xB3, 0, COND }, { "RECTANGLE", 0x93, 0xC8, MIDDLE }, { "RENUMBER", 0x99, 0xC7, LINES }, { "STEP", 0x88, 0, 0 },
  { "SAVE", 0x9A, 0xC7, MIDDLE }, { "SGN", 0xB4, 0, 0 }, { "SIN", 0xB5, 0, 0 }, { "SQR", 0xB6, 0, 0 }, { "SOUND", 0xD4, 0, MIDDLE },
  { "SPC", 0x89, 0, 0 }, { "STR$", 0xC3, 0, 0 }, { "STRING$(", 0xC4, 0, 0 }, { "STOP", 0xFA, 0, COND },
  { "STEREO", 0xA2, 0xC8, MIDDLE }, { "SUM", 0x8E, 0xC6, MIDDLE }, { "SWAP", 0x94, 0xC8, MIDDLE }, { "SYS", 0x99, 0xC8, MIDDLE },
  { "TAN", 0xB7, 0, 0 }, { "TAB(", 0x8A, 0, 0 }, { "TEMPO", 0x9F, 0xC8, MIDDLE }, { "TEXTLOAD", 0x9B, 0xC7, MIDDLE },
  { "TEXTSAVE", 0x9C, 0xC7, MIDDLE }, { "THEN", 0x8C, 0, LINES | START }, { "TIME", 0x91, 0, PSEUDO | COND | MIDDLE },
  { "TINT", 0x9C, 0xC8, MIDDLE }, { "TO", 0xB8, 0, 0 }, { "TRACE", 0xFC, 0, LINES | MIDDLE }, { "TRUE", 0xB9, 0, COND },
  { "TWINO", 0x9E, 0xC7, MIDDLE }, { "TWIN", 0x9D, 0xC7, COND }, { "UNTIL", 0xFD, 0, MIDDLE }, { "USR", 0xBA, 0, 0 },
  { "VDU", 0xEF, 0, MIDDLE }, { "VAL", 0xBB, 0, 0 }, { "VPOS", 0xBC, 0, COND }, { "VOICES", 0xA0, 0xC8, MIDDLE },
  { "VOICE", 0xA1, 0xC8, MIDDLE }, { "WHILE", 0x95, 0xC8, MIDDLE }, { "WHEN", 0xC9, 0, MIDDLE }, { "WAIT", 0x96, 0xC8, COND },
  { "WIDTH", 0xFE, 0, MIDDLE },
};
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))

/* What LIST shows for each token: one byte from &7F, and the two-byte groups from their second byte &8E. */
static const char *const SINGLE[129] = {
  "OTHERWISE", "AND", "DIV", "EOR", "MOD", "OR", "ERROR", "LINE", "OFF", "STEP", "SPC", "TAB(", "ELSE", "THEN", NULL, "OPENIN",
  "PTR", "PAGE", "TIME", "LOMEM", "HIMEM", "ABS", "ACS", "ADVAL", "ASC", "ASN", "ATN", "BGET", "COS", "COUNT", "DEG", "ERL", "ERR",
  "EVAL", "EXP", "EXT", "FALSE", "FN", "GET", "INKEY", "INSTR(", "INT", "LEN", "LN", "LOG", "NOT", "OPENUP", "OPENOUT", "PI",
  "POINT(", "POS", "RAD", "RND", "SGN", "SIN", "SQR", "TAN", "TO", "TRUE", "USR", "VAL", "VPOS", "CHR$", "GET$", "INKEY$",
  "LEFT$(", "MID$(", "RIGHT$(", "STR$", "STRING$(", "EOF", NULL, NULL, NULL, "WHEN", "OF", "ENDCASE", "ELSE", "ENDIF",
  "ENDWHILE", "PTR", "PAGE", "TIME", "LOMEM", "HIMEM", "SOUND", "BPUT", "CALL", "CHAIN", "CLEAR", "CLOSE", "CLG", "CLS", "DATA",
  "DEF", "DIM", "DRAW", "END", "ENDPROC", "ENVELOPE", "FOR", "GOSUB", "GOTO", "GCOL", "IF", "INPUT", "LET", "LOCAL", "MODE",
  "MOVE", "NEXT", "ON", "VDU", "PLOT", "PRINT", "PROC", "READ", "REM", "REPEAT", "REPORT", "RESTORE", "RETURN", "RUN", "STOP",
  "COLOUR", "TRACE", "UNTIL", "WIDTH", "OSCLI",
};
static const char *const FUNCTIONS[] = { "SUM", "BEAT" };
static const char *const COMMANDS[] = {
  "APPEND", "AUTO", "CRUNCH", "DELETE", "EDIT", "HELP", "LIST", "LOAD", "LVAR", "NEW", "OLD", "RENUMBER", "SAVE", "TEXTLOAD",
  "TEXTSAVE", "TWIN", "TWINO", "INSTALL",
};
static const char *const STATEMENTS[] = {
  "CASE", "CIRCLE", "FILL", "ORIGIN", "POINT", "RECTANGLE", "SWAP", "WHILE", "WAIT", "MOUSE", "QUIT", "SYS", "INSTALL", "LIBRARY",
  "TINT", "ELLIPSE", "BEATS", "TEMPO", "VOICES", "VOICE", "STEREO", "OVERLAY",
};

#define LINE_NUMBER 0x8D
#define REM 0xF4
#define PROC 0xF2
#define FN 0xA4
#define ELSE 0x8B
#define ELSE_FIRST 0xCC

/* ---- RISC OS Latin-1 ---- */

/* &80 to &9F, where RISC OS's Latin-1 has more than ISO's (0: none, kept as the C1 control of that code). */
static const uint16_t ACORN[32] = {
  0x20AC, 0x0174, 0x0175, 0, 0, 0x0176, 0x0177, 0, 0, 0, 0, 0, 0x2026, 0x2122, 0x2030, 0x2022,
  0x2018, 0x2019, 0x2039, 0x203A, 0x201C, 0x201D, 0x201E, 0x2013, 0x2014, 0x2212, 0x0152, 0x0153, 0x2020, 0x2021, 0xFB01, 0xFB02,
};

/* A byte as a character. Control characters (but tab) are shown by their pictures (U+2400 on), so that a
   line is one line and they can be seen; they go back to their bytes when saved. */
static uint32_t char_of(uint8_t b) {
  if (b == '\t' || (b >= 0x20 && b < 0x7F) || b >= 0xA0) return b;
  if (b < 0x20) return 0x2400 + b;
  if (b == 0x7F) return 0x2421;
  return ACORN[b - 0x80] ? ACORN[b - 0x80] : b;
}

/* A character's byte, or -1 if RISC OS's Latin-1 has none. */
static int byte_of(uint32_t c) {
  if (c == '\t' || (c >= 0x20 && c < 0x7F) || (c >= 0xA0 && c <= 0xFF)) return (int)c;
  if (c >= 0x2400 && c < 0x2420) return (int)(c - 0x2400);
  if (c == 0x2421) return 0x7F;
  for (int i = 0; i < 32; i++) if (ACORN[i] ? ACORN[i] == c : c == (uint32_t)(0x80 + i)) return 0x80 + i;
  return -1;
}

static size_t put_utf8(char *out, uint32_t c) {
  if (c < 0x80) { out[0] = (char)c; return 1; }
  if (c < 0x800) { out[0] = (char)(0xC0 | c >> 6); out[1] = (char)(0x80 | (c & 0x3F)); return 2; }
  out[0] = (char)(0xE0 | c >> 12); out[1] = (char)(0x80 | ((c >> 6) & 0x3F)); out[2] = (char)(0x80 | (c & 0x3F));
  return 3;
}

/* The next character of UTF-8 text (which is valid: a window's text always is), moving past it. */
static uint32_t next_utf8(const char **at, const char *end) {
  const unsigned char *s = (const unsigned char *)*at;
  uint32_t c = s[0];
  size_t n = c < 0x80 ? 1 : c < 0xE0 ? 2 : c < 0xF0 ? 3 : 4;
  if (n > (size_t)(end - *at)) n = (size_t)(end - *at);
  if (n == 2) c &= 0x1F; else if (n == 3) c &= 0x0F; else if (n == 4) c &= 0x07;
  for (size_t i = 1; i < n; i++) c = c << 6 | (s[i] & 0x3F);
  *at += n;
  return c;
}

/* ---- Listing ---- */

/* A line number after &8D. */
static unsigned line_number(const uint8_t *b) {
  unsigned top = b[0] ^ 0x54;
  return ((b[1] & 0x3F) | ((top << 2) & 0xC0)) | (((b[2] & 0x3F) | ((top << 4) & 0xC0)) << 8);
}

size_t basic_detokenise(const uint8_t *text, size_t n, char *out) {
  size_t o = 0;
  bool quoted = false, rest = false;
  for (size_t i = 0; i < n; i++) {
    uint8_t b = text[i];
    if (rest || quoted || b < 0x7F) {
      if (b == '"' && !rest) quoted = !quoted;
      o += put_utf8(out + o, char_of(b));
      continue;
    }
    const char *name = NULL;
    if (b == LINE_NUMBER && n - i > 3) {
      o += (size_t)sprintf(out + o, "%u", line_number(text + i + 1));
      i += 3;
      continue;
    }
    if ((b == 0xC6 || b == 0xC7 || b == 0xC8) && i + 1 < n) {
      unsigned k = text[i + 1] - 0x8Eu;
      const char *const *group = b == 0xC6 ? FUNCTIONS : b == 0xC7 ? COMMANDS : STATEMENTS;
      size_t count = b == 0xC6 ? COUNT(FUNCTIONS) : b == 0xC7 ? COUNT(COMMANDS) : COUNT(STATEMENTS);
      if (text[i + 1] >= 0x8E && k < count) { name = group[k]; i++; }
    } else name = SINGLE[b - 0x7F];
    /* (A token BASIC has no name for, which it cannot list either: shown as the character that is not one.) */
    if (!name) { o += put_utf8(out + o, 0xFFFD); continue; }
    o += (size_t)sprintf(out + o, "%s", name);
    if (b == REM) rest = true;
  }
  out[o] = 0;
  return o;
}

/* ---- Tokenising ---- */

static bool is_upper(uint8_t c) { return c >= 'A' && c <= 'Z'; }
static bool is_digit(uint8_t c) { return c >= '0' && c <= '9'; }
/* What may be in a name: what stops a COND keyword being one. */
static bool in_name(uint8_t c) { return is_upper(c) || (c >= 'a' && c <= 'z') || is_digit(c) || c == '_' || c == '`'; }

/* The keyword at text[i], and how much of the text it takes (with a full stop, if shortened), or NULL. */
static const struct keyword *keyword_at(const uint8_t *text, size_t i, size_t n, size_t *took) {
  for (size_t e = 0; e < COUNT(KEYWORDS); e++) {
    const char *name = KEYWORDS[e].name;
    size_t k = 0;
    while (name[k] && i + k < n && text[i + k] == (uint8_t)name[k]) k++;
    if (!name[k]) { *took = k; return &KEYWORDS[e]; }
    if (k && i + k < n && text[i + k] == '.') { *took = k + 1; return &KEYWORDS[e]; }
  }
  return NULL;
}

struct out { uint8_t *data; size_t len; };
static void put(struct out *o, uint8_t b) {
  if (o->len <= BASIC_MOST_TEXT) o->data[o->len] = b;
  o->len++;
}
static void copy(struct out *o, const uint8_t *text, size_t from, size_t to) { for (size_t i = from; i < to; i++) put(o, text[i]); }

size_t basic_tokenise(const uint8_t *text, size_t n, uint8_t *out_) {
  struct out o = { out_, 0 };
  /* At the start of a statement; numbers are line numbers; nothing but spaces yet. */
  bool start = true, lines = true, first = true;
  size_t i = 0;
  while (i < n) {
    uint8_t c = text[i];
    if (c == ' ') { put(&o, c); i++; continue; }
    bool was_first = first;
    first = false;
    if (c == '"') {
      size_t j = i + 1;
      while (j < n && text[j] != '"') j++;
      copy(&o, text, i, j < n ? j + 1 : n);
      i = j < n ? j + 1 : n;
      start = lines = false;
    } else if (c == ':') {
      put(&o, c); i++;
      start = true; lines = false;
    } else if (c == '*' && start) {
      copy(&o, text, i, n);
      break;
    } else if (c == ',') {
      put(&o, c); i++;
      start = false;
    } else if (c == '&') {
      /* (Hexadecimal, in either case, changes nothing about what follows.) */
      size_t j = i + 1;
      while (j < n && (is_digit(text[j]) || (text[j] >= 'A' && text[j] <= 'F') || (text[j] >= 'a' && text[j] <= 'f'))) j++;
      copy(&o, text, i, j);
      i = j;
    } else if (is_digit(c)) {
      size_t j = i;
      unsigned long value = 0;
      while (j < n && is_digit(text[j])) { if (value <= BASIC_LAST_LINE) value = value * 10 + (unsigned long)(text[j] - '0'); j++; }
      if (lines && value <= BASIC_LAST_LINE) {
        unsigned lo = value & 0xFF, hi = (unsigned)(value >> 8);
        put(&o, LINE_NUMBER);
        put(&o, (uint8_t)((((lo & 0xC0) >> 2) | ((hi & 0xC0) >> 4)) ^ 0x54));
        put(&o, (uint8_t)((lo & 0x3F) | 0x40));
        put(&o, (uint8_t)((hi & 0x3F) | 0x40));
        i = j;
      } else {
        /* (Not a line number: the number as it is, with any point in it.) */
        if (!lines) while (j < n && (is_digit(text[j]) || text[j] == '.')) j++;
        copy(&o, text, i, j);
        i = j;
        lines = false;
      }
      start = false;
    } else if (in_name(c)) {
      size_t took = 0;
      const struct keyword *k = is_upper(c) ? keyword_at(text, i, n, &took) : NULL;
      if (k && (k->does & COND) && i + took < n && in_name(text[i + took])) k = NULL;
      if (!k) {
        size_t j = i;
        while (j < n && in_name(text[j])) j++;
        copy(&o, text, i, j);
        i = j;
        start = lines = false;
        continue;
      }
      i += took;
      if (k->group) { put(&o, k->group); put(&o, k->token); }
      else {
        uint8_t token = k->token;
        if ((k->does & PSEUDO) && start) token += 0x40;
        if (token == ELSE && was_first) token = ELSE_FIRST;
        put(&o, token);
      }
      if (k->does & REST) { copy(&o, text, i, n); break; }
      if (!k->group && (k->token == PROC || k->token == FN)) {
        size_t j = i;
        while (j < n && in_name(text[j])) j++;
        copy(&o, text, i, j);
        i = j;
        start = lines = false;
        continue;
      }
      if (k->does & LINES) lines = true;
      else if (k->does & (MIDDLE | START)) lines = false;
      if (k->does & START) start = true;
      else if (k->does & MIDDLE) start = false;
    } else {
      put(&o, c); i++;
      start = lines = false;
    }
  }
  return o.len;
}

/* ---- Programs ---- */

struct line { char *text; uint8_t *bytes; size_t len; unsigned number; bool out_of_order; };
struct basic_program {
  struct line *lines;
  size_t count;
  /* Lines by their listing (open addressing; each slot a line's index plus one, or 0). */
  size_t *index, slots;
};

static uint64_t hash(const char *s, size_t n) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)s[i]) * 1099511628211ULL;
  return h;
}

static void *grab(size_t n) {
  void *p = calloc(1, n ? n : 1);
  if (!p) { fprintf(stderr, "Edit: out of memory\n"); exit(1); }
  return p;
}

/* Indexes the lines by their text, once they are all there. */
static void index_lines(struct basic_program *p) {
  p->slots = 16;
  while (p->slots < p->count * 2) p->slots *= 2;
  p->index = grab(p->slots * sizeof *p->index);
  for (size_t i = 0; i < p->count; i++) {
    size_t at = hash(p->lines[i].text, strlen(p->lines[i].text)) & (p->slots - 1);
    while (p->index[at]) at = (at + 1) & (p->slots - 1);
    p->index[at] = i + 1;
  }
}

/* The line of a program whose listing is `text` (n bytes) and is not yet `used`, else the first of them; or NULL. */
static const struct line *kept_line(const struct basic_program *p, const char *text, size_t n, bool *used) {
  if (!p || !p->count) return NULL;
  const struct line *first = NULL;
  for (size_t at = hash(text, n) & (p->slots - 1); p->index[at]; at = (at + 1) & (p->slots - 1)) {
    size_t i = p->index[at] - 1;
    const struct line *l = &p->lines[i];
    if (strlen(l->text) != n || memcmp(l->text, text, n)) continue;
    if (!used[i]) { used[i] = true; return l; }
    if (!first) first = l;
  }
  return first;
}

void basic_free(struct basic_program *p) {
  if (!p) return;
  for (size_t i = 0; i < p->count; i++) { free(p->lines[i].text); free(p->lines[i].bytes); }
  free(p->lines);
  free(p->index);
  free(p);
}

struct basic_program *basic_empty(void) {
  struct basic_program *p = grab(sizeof *p);
  index_lines(p);
  return p;
}

bool basic_is_program(const uint8_t *b, size_t n) {
  if (n < 2 || b[0] != 0x0D) return false;
  for (size_t i = 0;;) {
    if (i + 1 >= n || b[i] != 0x0D) return false;
    if (b[i + 1] == 0xFF) return i + 2 == n;
    if (i + 4 > n || b[i + 3] < 4 || i + b[i + 3] > n) return false;
    i += b[i + 3];
  }
}

/* Adds a line (its number and tokenised text) to a program being made, with its listing. */
static void add_line(struct basic_program *p, size_t *room, unsigned number, const uint8_t *body, size_t n, const char *listing, size_t listing_len) {
  if (p->count == *room) {
    *room = *room ? *room * 2 : 64;
    p->lines = realloc(p->lines, *room * sizeof *p->lines);
    if (!p->lines) { fprintf(stderr, "Edit: out of memory\n"); exit(1); }
  }
  struct line *l = &p->lines[p->count];
  l->number = number;
  l->len = n + 4;
  l->bytes = grab(l->len);
  l->bytes[0] = 0x0D; l->bytes[1] = (uint8_t)(number >> 8); l->bytes[2] = (uint8_t)number; l->bytes[3] = (uint8_t)l->len;
  memcpy(l->bytes + 4, body, n);
  l->text = grab(listing_len + 1);
  memcpy(l->text, listing, listing_len);
  l->out_of_order = p->count && p->lines[p->count - 1].number >= number;
  p->count++;
}

char *basic_open(const uint8_t *b, size_t n, struct basic_program **kept) {
  if (!basic_is_program(b, n)) return NULL;
  struct basic_program *p = grab(sizeof *p);
  size_t room = 0, size = 1, len = 0;
  for (size_t i = 0; b[i + 1] != 0xFF; i += b[i + 3]) size += 7 + (size_t)(b[i + 3] - 4) * 10;
  char *text = grab(size), *line = grab(7 + 255 * 10);
  for (size_t i = 0; b[i + 1] != 0xFF; i += b[i + 3]) {
    unsigned number = (unsigned)b[i + 1] << 8 | b[i + 2];
    size_t m = (size_t)sprintf(line, "%5u", number);
    m += basic_detokenise(b + i + 4, (size_t)(b[i + 3] - 4), line + m);
    add_line(p, &room, number, b + i + 4, (size_t)(b[i + 3] - 4), line, m);
    memcpy(text + len, line, m);
    len += m;
    text[len++] = '\n';
  }
  text[len] = 0;
  free(line);
  index_lines(p);
  *kept = p;
  return text;
}

static char *saying(const char *format, ...) __attribute__((format(printf, 1, 2)));
static char *saying(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  char *s = grab((size_t)n + 1);
  va_start(args, format);
  vsnprintf(s, (size_t)n + 1, format, args);
  va_end(args);
  return s;
}

static bool blank(const char *s, const char *end) {
  for (; s < end; s++) if (*s != ' ' && *s != '\t') return false;
  return true;
}

uint8_t *basic_save(const char *text, const struct basic_program *kept, size_t *n, struct basic_program **saved, char **why) {
  const char *end = text + strlen(text);
  /* Numbered (as a listing is) if any line starts with a number. */
  bool numbered = false;
  for (const char *s = text; s < end && !numbered;) {
    while (s < end && (*s == ' ' || *s == '\t')) s++;
    numbered = s < end && is_digit((uint8_t)*s);
    while (s < end && *s != '\n') s++;
    if (s < end) s++;
  }
  struct basic_program *p = grab(sizeof *p);
  size_t room = 0, row = 0;
  bool *used = grab((kept ? kept->count : 0) * sizeof *used + 1);
  uint8_t *latin = grab((size_t)(end - text) + 1), body[BASIC_MOST_TEXT + 1];
  /* Whether the line before was one kept as it was. */
  bool before_kept = false;
  *why = NULL;
  for (const char *s = text; s < end && !*why;) {
    const char *eol = memchr(s, '\n', (size_t)(end - s));
    if (!eol) eol = end;
    const char *line = s;
    s = eol < end ? eol + 1 : end;
    row++;
    if (numbered && blank(line, eol)) continue;
    const struct line *same = numbered ? kept_line(kept, line, (size_t)(eol - line), used) : NULL;
    unsigned number;
    const char *at = line;
    if (same) number = same->number;
    else if (numbered) {
      while (at < eol && (*at == ' ' || *at == '\t')) at++;
      if (at == eol || !is_digit((uint8_t)*at)) { *why = saying("line %zu of the text has no line number (some lines have one, so every line needs one)", row); break; }
      unsigned long value = 0;
      while (at < eol && is_digit((uint8_t)*at)) { if (value <= BASIC_LAST_LINE) value = value * 10 + (unsigned long)(*at - '0'); at++; }
      if (value > BASIC_LAST_LINE) { *why = saying("line %zu of the text is numbered past %d, the last line number", row, BASIC_LAST_LINE); break; }
      /* (A number alone is an empty line, as many programs have, though BASIC deletes a line so typed.) */
      number = (unsigned)value;
    } else {
      if (row + 9 > BASIC_LAST_LINE) { *why = saying("the text has too many lines to number from 10 (the last line number is %d)", BASIC_LAST_LINE); break; }
      number = (unsigned)(row + 9);
    }
    /* In order: each line after the one before it, but for lines as they were in a program that was not. */
    if (p->count && number <= p->lines[p->count - 1].number && !(same && (before_kept || same->out_of_order))) {
      *why = saying("line %zu of the text (%u) does not come after line %u, the line before it", row, number, p->lines[p->count - 1].number);
      break;
    }
    before_kept = same != NULL;
    if (same) {
      add_line(p, &room, number, same->bytes + 4, same->len - 4, line, (size_t)(eol - line));
      continue;
    }
    size_t m = 0;
    while (at < eol) {
      uint32_t c = next_utf8(&at, eol);
      int b = byte_of(c);
      if (b < 0) {
        char shown[5] = { 0 };
        put_utf8(shown, c < 0x10000 ? c : 0xFFFD);
        *why = saying("line %zu of the text (%u) has \"%s\" (U+%04X), which RISC OS's Latin-1 cannot hold", row, number, shown, (unsigned)c);
        break;
      }
      latin[m++] = (uint8_t)b;
    }
    if (*why) break;
    size_t len = basic_tokenise(latin, m, body);
    if (len > BASIC_MOST_TEXT) {
      *why = saying("line %zu of the text (%u) is too long to keep tokenised (%zu bytes; the most is %d)", row, number, len, BASIC_MOST_TEXT);
      break;
    }
    add_line(p, &room, number, body, len, line, (size_t)(eol - line));
  }
  free(used);
  free(latin);
  if (*why) { basic_free(p); return NULL; }
  size_t total = 2;
  for (size_t i = 0; i < p->count; i++) total += p->lines[i].len;
  uint8_t *bytes = grab(total), *o = bytes;
  for (size_t i = 0; i < p->count; i++) { memcpy(o, p->lines[i].bytes, p->lines[i].len); o += p->lines[i].len; }
  o[0] = 0x0D; o[1] = 0xFF;
  *n = total;
  index_lines(p);
  *saved = p;
  return bytes;
}
