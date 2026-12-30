// debug: a small line debugger for C programs of OSSys's own (ADR 0150). OSSys's own, BSD-3-Clause; written from the
// DWARF standard, LLVM's notes on WebAssembly's debugging information and the remote protocol's description.
//
//   debug program [argument...]   starts the program under /bin/debugserver, stopped before anything of it has run
//   debug -p pid [file]           attaches to a program that runs (debugserver --attach: it must have been granted
//                                 ossys:kernel/attach); such a program has breakpoints and steps only if it was
//                                 started with OSSYS_DEBUGGABLE=1 in its environment
//
// It is a client of the stub: everything it knows of the program comes as packets of GDB's remote protocol over a
// socket pair (the stop, the call stack by qWasmCallStack, a frame's base by qWasmLocal, memory by m), and the
// program's file, which it reads itself for the line table, the functions, the variables and their types (DWARF 4
// as clang writes it for wasm32 at -O0). The program keeps the terminal. Commands are gdb's familiar ones; `help`
// lists them.
//
// Stepping by line is made of the stub's step (one statement, into calls) and the line table. `step` steps until the
// line, the function or the frame is another. `next` does the same, and when a step has gone into a call it runs
// out of it: stop points on every statement of the function it must come back to, then on, looking at each stop for
// whether it is that frame's or one deeper (a recursive call's). `finish` runs out of the frame it is in the same
// way. Which frame is which is told by the frames' bases (a deeper frame's is lower), and by the stack's depth
// where a base is not known.
//
// A program with threads stops and goes on as a whole. The thread that came to the stop is the one shown, `thread`
// chooses another, and the one chosen is the one stepped, the others running meanwhile.
//
// Not read: location lists and any location that is not DW_OP_fbreg or DW_OP_addr (so a variable of an optimised
// build), DWARF 5, block scopes given as ranges, bit fields, arrays of more than one dimension by index, C++.
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include "rsp.h"

extern char **environ;
#define OBJECT (1ULL << 62)
enum { MOST = 2040, TEMPS = 900, DEPTH = 512 };

static void *grow(void *p, size_t n) {
  if (!(p = realloc(p, n ? n : 1))) { fputs("debug: out of memory\n", stderr); exit(1); }
  return p;
}
/* Room for one more of an array kept by count: doubled at each power of two. */
#define MORE(a, n) do { if (!((n) & ((n) - 1))) (a) = grow((a), ((n) ? (size_t)(n) * 2 : 1) * sizeof *(a)); } while (0)

// ---- The program's file: its sections, and DWARF --------------------------------------------------------

struct sec { const unsigned char *p; size_t n; };
static unsigned char *image;
static size_t image_size;
static unsigned code;  // where the code section's contents begin in the file: DWARF's addresses count from there
static struct sec s_line, s_info, s_abbrev, s_str;

struct rd { const unsigned char *p, *end; };
static unsigned u8(struct rd *r) { return r->p < r->end ? *r->p++ : 0; }
static unsigned u16(struct rd *r) { unsigned a = u8(r); return a | u8(r) << 8; }
static unsigned u32(struct rd *r) { unsigned a = u16(r); return a | u16(r) << 16; }
static uint64_t uleb(struct rd *r) {
  uint64_t v = 0;
  for (unsigned shift = 0, b = 0x80; b & 0x80; shift += 7) { if (r->p >= r->end) break; b = *r->p++; if (shift < 64) v |= (uint64_t)(b & 0x7f) << shift; }
  return v;
}
static int64_t sleb(struct rd *r) {
  uint64_t v = 0;
  unsigned shift = 0, b = 0x80;
  while (b & 0x80) { if (r->p >= r->end) break; b = *r->p++; if (shift < 64) v |= (uint64_t)(b & 0x7f) << shift; shift += 7; }
  if ((b & 0x40) && shift < 64) v |= ~0ULL << shift;
  return (int64_t)v;
}
static const char *str(struct rd *r) {
  const char *s = (const char *)r->p;
  while (r->p < r->end && *r->p) r->p++;
  if (r->p >= r->end) return "";
  r->p++;
  return s;
}

/* Reads the file and finds its sections: 0, or -1 if it is not a WebAssembly program. */
static int load(const char *path) {
  struct stat st;
  int f = open(path, O_RDONLY | O_CLOEXEC);
  if (f < 0 || fstat(f, &st) < 0) { if (f >= 0) close(f); return -1; }
  image_size = (size_t)st.st_size;
  image = grow(NULL, image_size + 1);
  for (size_t at = 0; at < image_size;) { ssize_t n = read(f, image + at, image_size - at); if (n <= 0) { close(f); return -1; } at += (size_t)n; }
  close(f);
  image[image_size] = 0;
  if (image_size < 8 || memcmp(image, "\0asm", 4)) return -1;
  struct rd r = { image + 8, image + image_size };
  while (r.p < r.end) {
    unsigned id = u8(&r);
    uint64_t n = uleb(&r);
    if (n > (uint64_t)(r.end - r.p)) break;
    struct rd body = { r.p, r.p + n };
    if (id == 10) code = (unsigned)(r.p - image);
    if (id == 0) {
      uint64_t len = uleb(&body);
      const char *name = (const char *)body.p;
      if (len <= (uint64_t)(body.end - body.p)) {
        struct sec s = { body.p + len, (size_t)(body.end - body.p) - (size_t)len };
        if (len == 11 && !memcmp(name, ".debug_line", 11)) s_line = s;
        else if (len == 11 && !memcmp(name, ".debug_info", 11)) s_info = s;
        else if (len == 13 && !memcmp(name, ".debug_abbrev", 13)) s_abbrev = s;
        else if (len == 10 && !memcmp(name, ".debug_str", 10)) s_str = s;
      }
    }
    r.p += n;
  }
  return 0;
}

enum { T_ARRAY = 0x01, T_ENUM = 0x04, T_PARAM = 0x05, T_BLOCK = 0x0b, T_MEMBER = 0x0d, T_POINTER = 0x0f, T_UNIT = 0x11, T_STRUCT = 0x13, T_SUBROUTINE = 0x15,
  T_TYPEDEF = 0x16, T_UNION = 0x17, T_SUBRANGE = 0x21, T_BASE = 0x24, T_CONST = 0x26, T_ENUMERATOR = 0x28, T_SUBPROGRAM = 0x2e, T_VARIABLE = 0x34, T_VOLATILE = 0x35, T_RESTRICT = 0x37 };
enum { E_BOOL = 2, E_FLOAT = 4, E_SIGNED = 5, E_SCHAR = 6, E_UNSIGNED = 7, E_UCHAR = 8 };

struct member { const char *name; long at; unsigned type; };
/* A type, by its place in .debug_info. `to`: what it points to, names, qualifies or is an array of (0: none, so void). */
struct type { unsigned at, size, to, count; int tag, enc, dims, nmem; const char *name; struct member *mem; };
/* A variable or parameter: `how` 1 at `off` from its function's frame base, 2 at the address `off`, 0 somewhere this does not read. `lo`..`hi`: the code it is in scope for. */
struct var { const char *name; unsigned type, lo, hi; long off; int how, param; };
/* A function: its code from `low` to `high`, and the WebAssembly local that holds its frame base (-1: none this reads). */
struct func { const char *name; unsigned low, high; int base, nvars; struct var *vars; };

static struct type *types;
static struct func *funcs;
static struct var *globals;
static int ntypes, nfuncs, nglobals, skipped;
/* The directories the program's units were compiled in: a source file named from one of them is looked for there. */
static const char *comp_dirs[16];
static int ncomp_dirs;

struct attr { uint64_t n; const char *s; const unsigned char *b; size_t len; int form; };

/* One attribute's value: a number (a reference is made a place in the section), a string, or a block's bytes. 0 for a form not read. */
static int value(struct rd *r, unsigned form, unsigned unit, int64_t implicit, struct attr *a) {
  memset(a, 0, sizeof *a);
  a->form = (int)form;
  switch (form) {
    case 0x01: case 0x06: case 0x17: case 0x10: a->n = u32(r); return 1;      // addr, data4, sec_offset, ref_addr
    case 0x0b: case 0x0c: a->n = u8(r); return 1;                             // data1, flag
    case 0x05: a->n = u16(r); return 1;                                       // data2
    case 0x07: a->n = u32(r); a->n |= (uint64_t)u32(r) << 32; return 1;        // data8
    case 0x0d: a->n = (uint64_t)sleb(r); return 1;                            // sdata
    case 0x0f: a->n = uleb(r); return 1;                                      // udata
    case 0x08: a->s = str(r); return 1;                                       // string
    case 0x0e: { unsigned at = u32(r); a->s = at < s_str.n ? (const char *)s_str.p + at : ""; return 1; } // strp
    case 0x19: a->n = 1; return 1;                                            // flag_present
    case 0x21: a->n = (uint64_t)implicit; return 1;                           // implicit_const
    case 0x11: a->n = unit + u8(r); return 1;                                 // ref1
    case 0x12: a->n = unit + u16(r); return 1;                                // ref2
    case 0x13: a->n = unit + u32(r); return 1;                                // ref4
    case 0x15: a->n = unit + uleb(r); return 1;                               // ref_udata
    case 0x0a: a->len = u8(r); break;                                         // block1
    case 0x03: a->len = u16(r); break;                                        // block2
    case 0x04: a->len = u32(r); break;                                        // block4
    case 0x09: case 0x18: a->len = (size_t)uleb(r); break;                    // block, exprloc
    case 0x1e: a->len = 16; break;                                            // data16
    case 0x14: case 0x20: a->len = 8; break;                                  // ref8, ref_sig8
    case 0x16: return value(r, (unsigned)uleb(r), unit, implicit, a);         // indirect
    default: return 0;
  }
  if (a->len > (size_t)(r->end - r->p)) a->len = (size_t)(r->end - r->p);
  a->b = r->p; r->p += a->len;
  return 1;
}

/* A variable's place from its location: one operation with one operand, DW_OP_fbreg or DW_OP_addr. */
static void place_of(const struct attr *a, struct var *v) {
  struct rd r = { a->b, a->b + a->len };
  if (!a->b || !a->len) return;
  if (a->b[0] == 0x91) { r.p++; v->off = (long)sleb(&r); if (r.p == r.end) v->how = 1; }
  else if (a->b[0] == 0x03 && a->len == 5) { r.p++; v->off = (long)u32(&r); v->how = 2; }
}

/* The functions, variables and types of .debug_info. */
static void read_info(void) {
  struct rd r = { s_info.p, s_info.p + s_info.n };
  enum { NONE, UNIT, FUNC, TYPE };
  static struct { int kind, index; unsigned lo, hi; } open[64];
  while (r.end - r.p >= 11) {
    unsigned unit = (unsigned)(r.p - s_info.p), length = u32(&r);
    const unsigned char *end = length <= (size_t)(s_info.p + s_info.n - r.p) ? r.p + length : s_info.p + s_info.n;
    unsigned version = u16(&r), table = u32(&r), address = u8(&r);
    int depth = 0;
    if (version < 2 || version > 4 || address != 4 || table >= s_abbrev.n) { skipped++; r.p = end; continue; }
    while (r.p < end) {
      unsigned at = (unsigned)(r.p - s_info.p), abbrev = (unsigned)uleb(&r);
      if (!abbrev) { if (depth) depth--; continue; }
      // (The abbreviation: found by reading its unit's table from the start; clang's tables are short.)
      struct rd t = { s_abbrev.p + table, s_abbrev.p + s_abbrev.n };
      unsigned tag = 0, children = 0, found = 0;
      for (unsigned c; (c = (unsigned)uleb(&t)) != 0;) {
        tag = (unsigned)uleb(&t); children = u8(&t);
        if (c == abbrev) { found = 1; break; }
        for (;;) { unsigned a = (unsigned)uleb(&t), f = (unsigned)uleb(&t); if (f == 0x21) sleb(&t); if (!a && !f) break; if (t.p >= t.end) break; }
      }
      if (!found) { skipped++; r.p = end; break; }
      const char *name = "", *comp_dir = NULL;
      uint64_t low = 0, high = 0, size = 0, type = 0, count = 0, upper = 0, at_member = 0, constant = 0, enc = 0;
      int has_low = 0, has_high = 0, high_offset = 0, has_count = 0, has_upper = 0, bad = 0;
      struct attr loc = { 0 }, base = { 0 };
      for (;;) {
        unsigned a = (unsigned)uleb(&t), f = (unsigned)uleb(&t);
        int64_t implicit = f == 0x21 ? sleb(&t) : 0;
        struct attr v;
        if (!a && !f) break;
        if (!value(&r, f, unit, implicit, &v)) { bad = 1; break; }
        switch (a) {
          case 0x03: if (v.s) name = v.s; break;
          case 0x1b: comp_dir = v.s; break;
          case 0x11: low = v.n; has_low = 1; break;
          case 0x12: high = v.n; has_high = 1; high_offset = f != 0x01; break;
          case 0x0b: size = v.n; break;
          case 0x49: type = v.n; break;
          case 0x3e: enc = v.n; break;
          case 0x37: count = v.n; has_count = !v.b; break;
          case 0x2f: upper = v.n; has_upper = !v.b; break;
          case 0x38: at_member = v.n; break;
          case 0x1c: constant = v.n; break;
          case 0x02: loc = v; break;
          case 0x40: base = v; break;
        }
      }
      if (bad) { skipped++; r.p = end; break; }
      int kind = NONE, index = 0, parent = depth ? open[depth - 1].kind : NONE, pindex = depth ? open[depth - 1].index : 0;
      unsigned lo = depth ? open[depth - 1].lo : 0, hi = depth ? open[depth - 1].hi : 0;
      switch (tag) {
        case T_UNIT: {
          int known = 0;
          kind = UNIT;
          for (int i = 0; comp_dir && i < ncomp_dirs; i++) if (!strcmp(comp_dirs[i], comp_dir)) known = 1;
          if (comp_dir && *comp_dir && !known && ncomp_dirs < 16) comp_dirs[ncomp_dirs++] = comp_dir;
          break;
        }
        case T_SUBPROGRAM: {
          struct func f = { name, (unsigned)low, (unsigned)((high_offset ? low : 0) + high), -1, 0, NULL };
          if (base.b && base.len >= 3 && base.b[0] == 0xed && base.b[1] == 0) { struct rd e = { base.b + 2, base.b + base.len }; f.base = (int)uleb(&e); }
          // (A function the linker dropped keeps its entry, with no code: address 0 or all ones.)
          if (has_low && has_high && low && (unsigned)low != 0xffffffff && f.high > f.low) { MORE(funcs, nfuncs); funcs[nfuncs] = f; kind = FUNC; index = nfuncs++; lo = f.low; hi = f.high; }
          break;
        }
        case T_BLOCK:
          if (parent == FUNC) { kind = FUNC; index = pindex; if (has_low && has_high) { lo = (unsigned)low; hi = (unsigned)((high_offset ? low : 0) + high); } }
          break;
        case T_PARAM: case T_VARIABLE: {
          struct var v = { name, (unsigned)type, lo, hi, 0, 0, tag == T_PARAM };
          place_of(&loc, &v);
          if (!*name) break;
          // (A global the linker dropped keeps its entry, at no address: 0 or all ones.)
          if (parent == UNIT) { if (v.how == 2 && v.off && (unsigned)v.off != 0xffffffff) { MORE(globals, nglobals); globals[nglobals++] = v; } }
          else if (parent == FUNC) { struct func *f = &funcs[pindex]; MORE(f->vars, f->nvars); f->vars[f->nvars++] = v; }
          break;
        }
        case T_MEMBER: case T_ENUMERATOR:
          if (parent == TYPE) { struct type *p = &types[pindex]; MORE(p->mem, p->nmem); p->mem[p->nmem++] = (struct member){ name, (long)(tag == T_MEMBER ? at_member : constant), (unsigned)type }; }
          break;
        case T_SUBRANGE:
          if (parent == TYPE) { struct type *p = &types[pindex]; unsigned n = has_count ? (unsigned)count : has_upper ? (unsigned)upper + 1 : 0; p->count = p->dims++ ? p->count * n : n; }
          break;
        case T_BASE: case T_POINTER: case T_STRUCT: case T_UNION: case T_TYPEDEF: case T_CONST: case T_VOLATILE: case T_RESTRICT: case T_ARRAY: case T_ENUM: case T_SUBROUTINE:
          MORE(types, ntypes);
          types[ntypes] = (struct type){ at, (unsigned)size, (unsigned)type, 0, (int)tag, (int)enc, 0, 0, *name ? name : NULL, NULL };
          kind = TYPE; index = ntypes++;
          break;
      }
      if (children && depth < 64) { open[depth].kind = kind; open[depth].index = index; open[depth].lo = lo; open[depth].hi = hi; depth++; }
      else if (children) { skipped++; r.p = end; break; }
    }
    r.p = end;
  }
}

/* The line table, a row an index: `flags` 1 begins a statement, 2 ends a sequence, 4 ends a function's prologue. */
struct row { unsigned addr, line; int file, flags; };
static struct row *rows;
static char **files;
static int nrows, nfiles;
/* The stop points as the personality makes them: each statement's first place past its function's prologue. `row` is the row that names its line. */
struct place { unsigned addr; int row; };
static struct place *places;
static int nplaces;

static int file_number(const char *dir, const char *name) {
  size_t n = strlen(dir) + strlen(name) + 2;
  char *full = grow(NULL, n);
  if (*dir && name[0] != '/') snprintf(full, n, "%s/%s", dir, name); else snprintf(full, n, "%s", name);
  for (int i = 0; i < nfiles; i++) if (!strcmp(files[i], full)) { free(full); return i; }
  MORE(files, nfiles);
  files[nfiles] = full;
  return nfiles++;
}

static int by_addr(const void *a, const void *b) { unsigned x = ((const struct place *)a)->addr, y = ((const struct place *)b)->addr; return x < y ? -1 : x > y; }

static void read_lines(void) {
  struct rd r = { s_line.p, s_line.p + s_line.n };
  while (r.end - r.p >= 10) {
    unsigned length = u32(&r);
    const unsigned char *end = length <= (size_t)(s_line.p + s_line.n - r.p) ? r.p + length : s_line.p + s_line.n;
    unsigned version = u16(&r);
    if (version < 2 || version > 4) { r.p = end; continue; }
    unsigned header = u32(&r);
    const unsigned char *program = r.p + header;
    unsigned unit = u8(&r);
    if (version >= 4) u8(&r);
    int statement = u8(&r) != 0, line_base = (signed char)u8(&r);
    unsigned line_range = u8(&r), opcode_base = u8(&r), lengths[256] = { 0 };
    for (unsigned i = 1; i < opcode_base; i++) lengths[i] = u8(&r);
    const char *dirs[256] = { "" };
    int ndirs = 1, map[1024] = { 0 }, nmap = 1;
    for (const char *d = str(&r); *d; d = str(&r)) if (ndirs < 256) dirs[ndirs++] = d;
    for (const char *f = str(&r); *f; f = str(&r)) { unsigned d = (unsigned)uleb(&r); uleb(&r); uleb(&r); if (nmap < 1024) map[nmap++] = file_number(d < (unsigned)ndirs ? dirs[d] : "", f); }
    if (program > end || !line_range) { r.p = end; continue; }
    r.p = program;
    unsigned addr = 0, line = 1, file = 1;
    int stmt = statement, prologue = 0, first = nrows, dead = 0;
#define ROW(last) do { MORE(rows, nrows); rows[nrows++] = (struct row){ addr, line, file < (unsigned)nmap ? map[file] : 0, (stmt ? 1 : 0) | ((last) ? 2 : 0) | (prologue ? 4 : 0) }; prologue = 0; } while (0)
    while (r.p < end) {
      unsigned op = u8(&r);
      if (op >= opcode_base) { unsigned adj = op - opcode_base; addr += adj / line_range * unit; line += (unsigned)(line_base + (int)(adj % line_range)); ROW(0); }
      else if (op == 0) {
        uint64_t n = uleb(&r);
        const unsigned char *next = n <= (uint64_t)(end - r.p) ? r.p + n : end;
        unsigned sub = u8(&r);
        if (sub == 1) {
          ROW(1);
          // (A function the linker left out keeps its sequence, at no address: counted on from there its rows would fall on others'.)
          if (dead) { nrows = first; dead = 0; }
          // (This sequence's stop points: the rows that begin statements, from the end of the prologue.)
          int begin = first + 1;
          for (int k = first; k < nrows - 1; k++) if (rows[k].flags & 4) { begin = k; break; }
          for (int k = begin; k < nrows - 1; k++) if ((rows[k].flags & 1) && rows[k].line > 0 && (k == begin || rows[k].addr != rows[k - 1].addr)) { MORE(places, nplaces); places[nplaces++] = (struct place){ rows[k].addr, k }; }
          first = nrows; addr = 0; line = 1; file = 1; stmt = statement;
        }
        else if (sub == 2) { addr = u32(&r); dead = !addr || addr == ~0u; }
        else if (sub == 3) { const char *f = str(&r); unsigned d = (unsigned)uleb(&r); if (nmap < 1024) map[nmap++] = file_number(d < (unsigned)ndirs ? dirs[d] : "", f); }
        r.p = next;
      }
      else if (op == 1) ROW(0);
      else if (op == 2) addr += (unsigned)uleb(&r) * unit;
      else if (op == 3) line += (unsigned)sleb(&r);
      else if (op == 4) file = (unsigned)uleb(&r);
      else if (op == 6) stmt = !stmt;
      else if (op == 8) addr += (255 - opcode_base) / line_range * unit;
      else if (op == 9) addr += u16(&r);
      else if (op == 10) prologue = 1;
      else for (unsigned n = lengths[op]; n > 0; n--) uleb(&r);
    }
    r.p = end;
  }
  qsort(places, (size_t)nplaces, sizeof *places, by_addr);
}

static struct func *func_at(unsigned addr) {
  for (int i = 0; i < nfuncs; i++) if (addr >= funcs[i].low && addr < funcs[i].high) return &funcs[i];
  return NULL;
}
static struct func *func_named(const char *name) {
  for (int i = 0; i < nfuncs; i++) if (!strcmp(funcs[i].name, name)) return &funcs[i];
  return NULL;
}
/* The row that names the line of the code at `addr`: the one at or last before it, within `f`; -1 if none. */
static int row_at(const struct func *f, unsigned addr) {
  int best = -1;
  for (int i = 0; i < nrows; i++) if (rows[i].addr >= f->low && rows[i].addr <= addr && !(rows[i].flags & 2) && (best < 0 || rows[i].addr >= rows[best].addr)) best = i;
  return best;
}
static const char *base_name(const char *path) { const char *s = strrchr(path, '/'); return s ? s + 1 : path; }
static struct type *type_at(unsigned at) {
  int lo = 0, hi = ntypes - 1;
  while (at && lo <= hi) { int mid = (lo + hi) / 2; if (types[mid].at < at) lo = mid + 1; else if (types[mid].at > at) hi = mid - 1; else return &types[mid]; }
  return NULL;
}
/* A type without its names and qualifiers. */
static struct type *plain(unsigned at) {
  struct type *t = type_at(at);
  for (int i = 0; t && i < 32 && (t->tag == T_TYPEDEF || t->tag == T_CONST || t->tag == T_VOLATILE || t->tag == T_RESTRICT); i++) t = type_at(t->to);
  return t;
}
static unsigned size_of(unsigned at) {
  struct type *t = plain(at);
  if (!t) return 0;
  if (t->tag == T_POINTER) return 4;
  if (t->tag == T_ARRAY) return t->count * size_of(t->to);
  return t->size;
}
static void type_name(unsigned at, char *to, size_t n) {
  struct type *t = type_at(at);
  char inner[160];
  if (!t) { snprintf(to, n, "void"); return; }
  if (t->tag == T_POINTER) { type_name(t->to, inner, sizeof inner); snprintf(to, n, "%s *", inner); }
  else if (t->tag == T_CONST) { type_name(t->to, inner, sizeof inner); snprintf(to, n, "const %s", inner); }
  else if (t->tag == T_VOLATILE || t->tag == T_RESTRICT) type_name(t->to, to, n);
  else if (t->tag == T_ARRAY) { type_name(t->to, inner, sizeof inner); snprintf(to, n, "%s [%u]", inner, t->count); }
  else if (t->tag == T_SUBROUTINE) snprintf(to, n, "function");
  else snprintf(to, n, "%s%s", t->tag == T_STRUCT ? "struct " : t->tag == T_UNION ? "union " : t->tag == T_ENUM ? "enum " : "", t->name ? t->name : "{...}");
}

// ---- The stub: packets ----------------------------------------------------------------------------------

static int stub = -1, attached, live, ran;
static pid_t stub_pid;
static unsigned tid;
static volatile sig_atomic_t interrupted;
static char pkt[2 * 8192 + 64];

static void gone(void) {
  if (stub >= 0) close(stub);
  stub = -1; live = 0;
  if (stub_pid > 0) { waitpid(stub_pid, NULL, 0); stub_pid = 0; }
}

static int digit(int c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; }

static void put(const char *s) {
  char out[512];
  unsigned sum = 0;
  for (const char *c = s; *c; c++) sum += (unsigned char)*c;
  int n = snprintf(out, sizeof out, "$%s#%02x", s, sum & 0xff);
  for (int at = 0; stub >= 0 && at < n;) { ssize_t w = write(stub, out + at, (size_t)(n - at)); if (w < 0 && errno == EINTR) continue; if (w <= 0) { gone(); return; } at += (int)w; }
}

/* The next byte from the stub; -1 when it has gone. While the program runs (`running`), Ctrl-C is passed on as the
   protocol's interrupt, if the program has not stopped by itself for the terminal's SIGINT a moment later. */
static int byte(int running) {
  static unsigned char buf[4096];
  static size_t have, at;
  if (running < 0) { have = at = 0; return 0; }
  while (at == have) {
    struct pollfd p = { stub, POLLIN, 0 };
    if (stub < 0) return -1;
    int r = poll(&p, 1, running && interrupted ? 300 : -1);
    if (r == 0 && interrupted) { interrupted = 0; if (write(stub, "\x03", 1) < 0) { gone(); return -1; } continue; }
    if (r < 0) { if (errno == EINTR) continue; gone(); return -1; }
    ssize_t n = read(stub, buf, sizeof buf);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) { gone(); return -1; }
    have = (size_t)n; at = 0;
  }
  return buf[at++];
}

/* A packet's contents into `pkt`: their length, or -1 when the stub has gone. What the program wrote (`O`) is shown. */
static int get(int running) {
  for (;;) {
    int c = byte(running);
    size_t n = 0;
    if (c < 0) return -1;
    if (c != '$') continue;
    while ((c = byte(running)) >= 0 && c != '#') { if (c == '}') c = byte(running) ^ 0x20; if (n < sizeof pkt - 1) pkt[n++] = (char)c; }
    if (byte(running) < 0 || byte(running) < 0) return -1;
    pkt[n] = 0;
    if (pkt[0] == 'O' && n > 1 && digit(pkt[1]) >= 0) {
      for (size_t i = 1; i + 1 < n; i += 2) putchar(digit(pkt[i]) << 4 | digit(pkt[i + 1]));
      fflush(stdout);
      continue;
    }
    return (int)n;
  }
}

/* A request and its answer, in `pkt`: "" when the stub has gone. */
static const char *ask(const char *format, ...) {
  char req[400];
  va_list ap;
  va_start(ap, format);
  vsnprintf(req, sizeof req, format, ap);
  va_end(ap);
  put(req);
  if (get(0) < 0) pkt[0] = 0;
  return pkt;
}

static uint64_t little(const char *hex, int bytes) {
  uint64_t v = 0;
  for (int i = 0; i < bytes && digit(hex[2 * i]) >= 0 && digit(hex[2 * i + 1]) >= 0; i++) v |= (uint64_t)(digit(hex[2 * i]) << 4 | digit(hex[2 * i + 1])) << (8 * i);
  return v;
}

/* Reads `n` bytes of the program's memory at `addr`: how many it got. */
static size_t peek(unsigned addr, void *to, size_t n) {
  size_t got = 0;
  while (live && got < n) {
    size_t want = n - got > MOST ? MOST : n - got, i = 0;
    const char *r = ask("m%x,%zx", addr + (unsigned)got, want);
    if (r[0] == 'E' || !r[0]) break;
    for (; i < want && digit(r[2 * i]) >= 0 && digit(r[2 * i + 1]) >= 0; i++) ((unsigned char *)to)[got + i] = (unsigned char)(digit(r[2 * i]) << 4 | digit(r[2 * i + 1]));
    got += i;
    if (i < want) break;
  }
  return got;
}

// ---- The stop: the call stack and its frames ----------------------------------------------------------------

/* How the program last stopped: 'T' a stop (its signal; `why` 1 a breakpoint, 2 a step), 'W' its exit, 'X' its end by a signal. */
static struct { int kind, sig, why; } stop;
static unsigned pcs[DEPTH];        // each frame's place in the code (an outer frame's is its call's)
static unsigned bases[DEPTH];
static char based[DEPTH];
static int depth, sel;

/* The call stack as the stub has it at this stop. */
static void took_stack(void) {
  const char *r = ask("qWasmCallStack:%x", tid);
  depth = sel = 0;
  memset(based, 0, sizeof based);
  for (; depth < DEPTH && strlen(r) >= 16; r += 16, depth++) {
    uint64_t at = little(r, 8);
    pcs[depth] = at >> 62 == 1 && (unsigned)at >= code + (depth ? 1u : 0u) ? (unsigned)at - code - (depth ? 1 : 0) : 0;
  }
}

static void took_stop(void) {
  const char *r;
  memset(&stop, 0, sizeof stop);
  depth = sel = 0;
  if (!pkt[0]) { stop.kind = 'X'; stop.sig = SIGKILL; live = 0; return; }
  stop.kind = pkt[0];
  stop.sig = (int)little(pkt + 1, 1);
  if (pkt[0] != 'W') stop.sig = rsp_to_signal(stop.sig); // (ours from here on)
  if (stop.kind != 'T') { live = 0; return; }
  if ((r = strstr(pkt, "thread:"))) tid = (unsigned)strtoul(r + 7, NULL, 16);
  stop.why = strstr(pkt, "reason:breakpoint") ? 1 : strstr(pkt, "reason:trace") ? 2 : 0;
  took_stack();
}

/* Thread `t` is the one looked at, and stepped. */
static void choose(unsigned t) { tid = t; ask("Hg%x", t); took_stack(); }
/* The thread last said to be the one looked at. */
static unsigned told_tid;

/* The function of frame `i` and its line's row (-1: not known). */
static struct func *frame_func(int i) { return i < depth && pcs[i] ? func_at(pcs[i]) : NULL; }
static int frame_row(int i) { struct func *f = frame_func(i); return f ? row_at(f, pcs[i]) : -1; }
/* Frame `i`'s base: 0 where it is not known. */
static unsigned frame_base(int i) {
  struct func *f = frame_func(i);
  if (i >= depth) return 0;
  if (!based[i]) {
    based[i] = 1; bases[i] = 0;
    if (f && f->base >= 0) { const char *r = ask("qWasmLocal:%d;%d", i, f->base); if (r[0] && r[0] != 'E') bases[i] = (unsigned)little(r, 4); }
  }
  return bases[i];
}

/* The program goes on (`how`: 'c' or 's'), passing on the signal it stopped for unless that was the debugger's own way of stopping it. */
static void resume(int how) {
  int sig = stop.kind == 'T' && stop.sig != SIGTRAP && stop.sig != SIGINT && stop.sig != SIGSTOP ? stop.sig : 0;
  unsigned who = tid;
  char req[40], pass[8] = "";
  fflush(stdout);
  interrupted = 0;
  for (;;) {
    if (sig) snprintf(pass, sizeof pass, ";C%02x", rsp_from_signal(sig));
    if (how == 's') snprintf(req, sizeof req, "vCont%s;s:%x", pass, who); else snprintf(req, sizeof req, "vCont%s;c", pass);
    put(req);
    if (get(1) < 0) pkt[0] = 0;
    ran = 1;
    took_stop();
    // (The signals a program gets in the ordinary way of things are passed on unseen, as debuggers do.)
    if (stop.kind != 'T' || (stop.sig != SIGCHLD && stop.sig != SIGALRM && stop.sig != SIGWINCH && stop.sig != SIGURG && stop.sig != SIGIO && stop.sig != SIGVTALRM && stop.sig != SIGPROF) || interrupted) break;
    sig = stop.sig;
  }
  interrupted = 0;
}

// ---- Values -------------------------------------------------------------------------------------------------

static void show_text(unsigned addr, unsigned most) {
  unsigned char s[201];
  size_t want = most && most < 200 ? most : 200, n = peek(addr, s, want), len = 0;
  while (len < n && s[len]) len++;
  if (!n) { printf("<cannot read memory at 0x%x>", addr); return; }
  putchar('"');
  for (size_t i = 0; i < len; i++) { if (s[i] == '\n') fputs("\\n", stdout); else if (s[i] == '\t') fputs("\\t", stdout); else if (s[i] == '"' || s[i] == '\\') printf("\\%c", s[i]); else if (s[i] < 32 || s[i] > 126) printf("\\%03o", s[i]); else putchar(s[i]); }
  putchar('"');
  if (len == n && n == 200) fputs("...", stdout);
}

static int is_char(unsigned at) { struct type *t = plain(at); return t && t->tag == T_BASE && t->size == 1 && (t->enc == E_SCHAR || t->enc == E_UCHAR); }

/* Shows the value of type `at` that is at `addr` in the program's memory. */
static void show(unsigned at, unsigned addr, int level) {
  struct type *t = plain(at);
  unsigned char b[16] = { 0 };
  if (!t) { fputs("<a type this debugger does not read>", stdout); return; }
  if (t->tag == T_STRUCT || t->tag == T_UNION) {
    if (level > 3) { fputs("{...}", stdout); return; }
    putchar('{');
    for (int i = 0; i < t->nmem; i++) { printf("%s%s = ", i ? ", " : "", t->mem[i].name); show(t->mem[i].type, addr + (unsigned)t->mem[i].at, level + 1); }
    putchar('}');
    return;
  }
  if (t->tag == T_ARRAY) {
    unsigned each = size_of(t->to);
    if (is_char(t->to)) { show_text(addr, t->count); return; }
    if (level > 3 || !each) { fputs("{...}", stdout); return; }
    putchar('{');
    for (unsigned i = 0; i < t->count && i < 200; i++) { if (i) fputs(", ", stdout); show(t->to, addr + i * each, level + 1); }
    fputs(t->count > 200 ? ", ...}" : "}", stdout);
    return;
  }
  unsigned size = t->tag == T_POINTER ? 4 : t->size;
  if (!size || size > 16) { fputs("<a value this debugger does not show>", stdout); return; }
  if (peek(addr, b, size) != size) { printf("<cannot read memory at 0x%x>", addr); return; }
  uint64_t u = 0;
  memcpy(&u, b, size > 8 ? 8 : size);
  int64_t s = size >= 8 ? (int64_t)u : (int64_t)(u << (64 - 8 * size)) >> (64 - 8 * size);
  if (t->tag == T_POINTER) {
    if (!level && !is_char(t->to)) { char name[200]; type_name(at, name, sizeof name); printf("(%s) ", name); }
    printf("0x%x", (unsigned)u);
    if (u && is_char(t->to)) { putchar(' '); show_text((unsigned)u, 0); }
  } else if (t->tag == T_ENUM) {
    for (int i = 0; i < t->nmem; i++) if (t->mem[i].at == (long)s) { fputs(t->mem[i].name, stdout); return; }
    printf("%lld", (long long)s);
  } else if (t->enc == E_FLOAT) {
    if (size == 4) { float f; memcpy(&f, b, 4); printf("%g", (double)f); }
    else if (size == 8) { double d; memcpy(&d, b, 8); printf("%.17g", d); }
    else fputs("<a long double, which this debugger does not show>", stdout);
  } else if (t->enc == E_BOOL) fputs(u ? "true" : "false", stdout);
  else if (t->enc == E_SCHAR || t->enc == E_UCHAR) {
    int c = (int)(t->enc == E_SCHAR ? s : (int64_t)u);
    if (c >= 32 && c < 127) printf("%d '%c'", c, c); else printf("%d '\\%03o'", c, c & 0xff);
  } else if (t->enc == E_UNSIGNED) printf("%llu", (unsigned long long)u);
  else printf("%lld", (long long)s);
}

/* Where variable `v` of frame `frame` is: 1 and its address, or 0 with why not said. */
static int var_addr(const struct var *v, int frame, unsigned *addr, int quiet) {
  if (v->how == 2) { *addr = (unsigned)v->off; return 1; }
  if (v->how == 1) {
    unsigned base = frame_base(frame);
    if (base) { *addr = base + (unsigned)v->off; return 1; }
    if (!quiet) printf("%s is in a frame whose base is not known here.\n", v->name);
    return 0;
  }
  if (!quiet) printf("%s is somewhere this debugger does not read (a location list or an expression: was the program built at -O0?).\n", v->name);
  return 0;
}

/* The variable called `name` as frame `frame` sees it: the innermost in scope, then any of the function's, then a global. */
static const struct var *find_var(const char *name, int frame) {
  struct func *f = live ? frame_func(frame) : NULL;
  const struct var *best = NULL;
  for (int i = 0; f && i < f->nvars; i++) {
    const struct var *v = &f->vars[i];
    if (strcmp(v->name, name)) continue;
    int in = pcs[frame] >= v->lo && pcs[frame] < v->hi, was = best && pcs[frame] >= best->lo && pcs[frame] < best->hi;
    if (!best || (in && !was) || (in && was && v->hi - v->lo <= best->hi - best->lo)) best = v;
  }
  for (int i = 0; !best && i < nglobals; i++) if (!strcmp(globals[i].name, name)) best = &globals[i];
  return best;
}

/* An expression: a name, then .member, ->member and [number], with * before it for what a pointer points to. Its
   type and address, or 0 with why not said. */
static int eval(const char *text, unsigned *type, unsigned *addr) {
  char name[128];
  const char *p = text;
  int stars = 0;
  size_t n = 0;
  while (*p == '*' || *p == ' ') { if (*p == '*') stars++; p++; }
  while ((isalnum((unsigned char)*p) || *p == '_') && n < sizeof name - 1) name[n++] = *p++;
  name[n] = 0;
  if (!n || isdigit((unsigned char)name[0])) { printf("\"%s\": this debugger prints a variable, its fields (a.b, p->b), an element (a[3]) and what a pointer points to (*p): no other expression.\n", text); return 0; }
  const struct var *v = find_var(name, sel);
  if (!live) { puts("The program is not being run."); return 0; }
  if (!v) { printf("No variable \"%s\" is known here.\n", name); return 0; }
  if (!var_addr(v, sel, addr, 0)) return 0;
  *type = v->type;
  for (;;) {
    struct type *t = plain(*type);
    while (*p == ' ') p++;
    if (!*p) break;
    if (*p == '.' || (p[0] == '-' && p[1] == '>')) {
      int arrow = *p == '-';
      p += arrow ? 2 : 1;
      for (n = 0; (isalnum((unsigned char)*p) || *p == '_') && n < sizeof name - 1;) name[n++] = *p++;
      name[n] = 0;
      if (arrow) {
        unsigned ptr = 0;
        if (!t || t->tag != T_POINTER) { puts("-> wants a pointer to a structure."); return 0; }
        if (peek(*addr, &ptr, 4) != 4) { printf("Cannot read memory at 0x%x.\n", *addr); return 0; }
        *addr = ptr; t = plain(t->to);
      }
      if (!t || (t->tag != T_STRUCT && t->tag != T_UNION)) { printf("%s wants a structure.\n", arrow ? "->" : "."); return 0; }
      int i = 0;
      while (i < t->nmem && strcmp(t->mem[i].name, name)) i++;
      if (i == t->nmem) { printf("There is no member named %s.\n", name); return 0; }
      *addr += (unsigned)t->mem[i].at; *type = t->mem[i].type;
    } else if (*p == '[') {
      char *end;
      long index = strtol(p + 1, &end, 0);
      while (*end == ' ') end++;
      if (end == p + 1 || *end != ']') { puts("An index must be a number: a[3]."); return 0; }
      p = end + 1;
      if (t && t->tag == T_ARRAY && t->dims > 1) { puts("An array of more than one dimension is not indexed by this debugger: print the whole of it."); return 0; }
      if (t && t->tag == T_POINTER) { unsigned ptr = 0; if (peek(*addr, &ptr, 4) != 4) { printf("Cannot read memory at 0x%x.\n", *addr); return 0; } *addr = ptr; }
      else if (!t || t->tag != T_ARRAY) { puts("[ ] wants an array or a pointer."); return 0; }
      *type = t->to;
      *addr += (unsigned)(index * (long)size_of(*type));
    } else { printf("\"%s\": this debugger prints a variable, its fields (a.b, p->b), an element (a[3]) and what a pointer points to (*p): no other expression.\n", text); return 0; }
  }
  for (; stars; stars--) {
    struct type *t = plain(*type);
    unsigned ptr = 0;
    if (!t || t->tag != T_POINTER || !plain(t->to)) { puts("* wants a pointer to something."); return 0; }
    if (peek(*addr, &ptr, 4) != 4) { printf("Cannot read memory at 0x%x.\n", *addr); return 0; }
    *addr = ptr; *type = t->to;
  }
  return 1;
}

// ---- Where it is ----------------------------------------------------------------------------------------

static const char *SIGNALS[] = { "0", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM",
  "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS" };
static const char *signal_name(int sig) { static char n[16]; if (sig > 0 && sig < 32) return SIGNALS[sig]; snprintf(n, sizeof n, "signal %d", sig); return n; }

/* A source file's lines, the last one read kept. */
static char *source, *source_of;
static size_t source_size;
static const char *source_line(const char *file, unsigned line, size_t *len) {
  if (!source_of || strcmp(source_of, file)) {
    int f = open(file, O_RDONLY | O_CLOEXEC);
    struct stat st;
    for (int i = 0; f < 0 && file[0] != '/' && i < ncomp_dirs; i++) { char full[4096]; snprintf(full, sizeof full, "%s/%s", comp_dirs[i], file); f = open(full, O_RDONLY | O_CLOEXEC); }
    if (f < 0) f = open(base_name(file), O_RDONLY | O_CLOEXEC);
    free(source); free(source_of); source = NULL; source_size = 0;
    source_of = strdup(file);
    if (f >= 0 && fstat(f, &st) == 0 && st.st_size > 0) {
      source = grow(NULL, (size_t)st.st_size);
      for (ssize_t n; source_size < (size_t)st.st_size && (n = read(f, source + source_size, (size_t)st.st_size - source_size)) > 0;) source_size += (size_t)n;
    }
    if (f >= 0) close(f);
  }
  const char *at = source, *end = source ? source + source_size : NULL;
  for (unsigned l = 1; at && at < end; l++) {
    const char *nl = memchr(at, '\n', (size_t)(end - at));
    if (l == line) { *len = (size_t)((nl ? nl : end) - at); return at; }
    if (!nl) break;
    at = nl + 1;
  }
  return NULL;
}

/* Where `list` goes on from. */
static const char *list_file;
static unsigned list_line;

static void show_args(int frame) {
  struct func *f = frame_func(frame);
  int shown = 0;
  putchar('(');
  for (int i = 0; f && i < f->nvars; i++) {
    unsigned addr;
    if (!f->vars[i].param) continue;
    printf("%s%s=", shown++ ? ", " : "", f->vars[i].name);
    if (var_addr(&f->vars[i], frame, &addr, 1)) show(f->vars[i].type, addr, 1); else fputs("?", stdout);
  }
  putchar(')');
}

/* Says where frame `frame` is: with `whole`, its function and arguments first; then its line of the source, if the file is there. */
static void where(int frame, int whole, const char *before) {
  struct func *f = frame_func(frame);
  int row = frame_row(frame);
  size_t len;
  const char *text;
  if (!f || row < 0) { printf("%s0x%x in ?? ()\n", before, frame < depth ? pcs[frame] : 0); return; }
  const char *file = files[rows[row].file];
  text = source_line(file, rows[row].line, &len);
  if (whole || !text) { printf("%s%s ", before, f->name); show_args(frame); printf(" at %s:%u\n", base_name(file), rows[row].line); }
  if (text) printf("%u\t%.*s\n", rows[row].line, (int)len, text);
  list_file = file; list_line = rows[row].line;
}

struct bp { int num; unsigned addr; };
static struct bp *bps;
static int nbps, next_bp = 1;
static struct bp *bp_at(unsigned addr) { for (int i = 0; i < nbps; i++) if (bps[i].addr == addr) return &bps[i]; return NULL; }

/* On (`how`: 'c' or 's') for the sake of thread `who`: another's stop is passed over, unless it is at a breakpoint of the user's or for a signal. */
static void resume_for(unsigned who, int how) {
  do { if (tid != who) choose(who); resume(how); } while (stop.kind == 'T' && stop.sig == SIGTRAP && tid != who && !(depth && bp_at(pcs[0]) && stop.why == 1));
}

/* Thread `t`'s name as the stub has it. */
static const char *thread_name(unsigned t) {
  static char name[64];
  const char *r = ask("qThreadExtraInfo,%x", t);
  size_t n = 0;
  for (; n < sizeof name - 1 && digit(r[2 * n]) >= 0 && digit(r[2 * n + 1]) >= 0; n++) name[n] = (char)(digit(r[2 * n]) << 4 | digit(r[2 * n + 1]));
  name[n] = 0;
  return name;
}

/* Says how the program stopped. `whole`: with the function, as for a place newly come to. */
static void report(int whole) {
  if (stop.kind == 'W') { if (stop.sig) printf("[Program exited with status %d]\n", stop.sig); else puts("[Program exited normally]"); gone(); return; }
  if (stop.kind == 'X') { printf("\nProgram terminated with signal %s.\n", signal_name(stop.sig)); gone(); return; }
  struct bp *b = depth && stop.sig == SIGTRAP ? bp_at(pcs[0]) : NULL;
  if (told_tid && tid != told_tid) { printf("[Switching to thread %u (%s)]\n", tid, thread_name(tid)); whole = 1; }
  told_tid = tid;
  if (stop.sig != SIGTRAP) { printf("\nProgram received signal %s%s.\n", signal_name(stop.sig), stop.sig == SIGSTOP || stop.sig == SIGINT ? " (interrupted)" : ""); whole = 1; }
  else if (b && stop.why == 1) { printf("\nBreakpoint %d, ", b->num); whole = 1; }
  if (!depth || !frame_func(0)) {
    // (Not in code with a line: say the nearest frame that has one.)
    int i = 0;
    while (i < depth && !frame_func(i)) i++;
    if (i < depth) { printf("in code without debugging information, called from\n"); sel = i; where(i, 1, ""); }
    else puts(attached ? "(no frame with debugging information)" : "(nothing of the program has run yet)");
    return;
  }
  where(0, whole, "");
}

// ---- Starting, and breakpoints ------------------------------------------------------------------------------

static char **program;     // what to start: the program and its arguments
static char *path;         // the program's file, as the stub names it
static int attach_pid;
static const char *attach_file;
static int stopless;       // attached to, and not started so as to have stop points

static void sync_bp(const struct bp *b, int on) {
  const char *r = ask("%c0,%llx,1", on ? 'Z' : 'z', (unsigned long long)(OBJECT | (code + b->addr)));
  if (on && strcmp(r, "OK")) printf("Breakpoint %d could not be set in the program%s.\n", b->num, stopless ? ": it has no stop points" : "");
}

/* Starts the stub with the program (or attaches): 1 when it is there, stopped. */
static int start(void) {
  int sv[2], error;
  char fd[16], pid[16];
  char *argv[64];
  int n = 0;
  posix_spawn_file_actions_t to;
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) < 0) { perror("debug: socketpair"); return 0; }
  posix_spawn_file_actions_init(&to);
  posix_spawn_file_actions_adddup2(&to, sv[1], 3);
  snprintf(fd, sizeof fd, "--fd=3");
  argv[n++] = "debugserver"; argv[n++] = fd;
  if (attached) {
    // (Its program's file, said to the stub: one that holds the grant is started apart from what would let it look.)
    static char exe[4096];
    snprintf(pid, sizeof pid, "/proc/%d/exe", attach_pid);
    ssize_t len = attach_file ? -1 : readlink(pid, exe, sizeof exe - 1);
    if (len > 0) { exe[len] = 0; attach_file = exe; }
    else if (!attach_file) {
      int f;
      snprintf(pid, sizeof pid, "/proc/%d/cmdline", attach_pid);
      if ((f = open(pid, O_RDONLY | O_CLOEXEC)) >= 0) { len = read(f, exe, sizeof exe - 1); close(f); if (len > 0) { exe[len] = 0; if (exe[0] == '/') attach_file = exe; } }
    }
    snprintf(pid, sizeof pid, "%d", attach_pid);
    argv[n++] = "--attach"; argv[n++] = pid;
    if (attach_file) argv[n++] = (char *)attach_file;
  }
  else for (char **a = program; *a && n < 62; a++) argv[n++] = *a;
  argv[n] = NULL;
  // (By its whole path, as the shell would find it, and named so in its arguments: a grant, which attaching takes, goes by that.)
  char full[4096] = "/bin/debugserver";
  for (const char *dirs = getenv("PATH"); dirs && *dirs;) {
    size_t len = strcspn(dirs, ":");
    char at[4096];
    snprintf(at, sizeof at, "%.*s/debugserver", (int)len, dirs);
    if (len && at[0] == '/' && access(at, X_OK) == 0) { snprintf(full, sizeof full, "%s", at); break; }
    dirs += len + (dirs[len] == ':');
  }
  argv[0] = full;
  error = posix_spawn(&stub_pid, full, &to, NULL, argv, environ);
  posix_spawn_file_actions_destroy(&to);
  close(sv[1]);
  if (error) { close(sv[0]); stub_pid = 0; fprintf(stderr, "debug: debugserver: %s\n", strerror(error)); return 0; }
  stub = sv[0]; live = 1; ran = attached;
  byte(-1);
  // (Its first answer comes with an acknowledgement, which is passed over; then neither side sends any.)
  if (strcmp(ask("QStartNoAckMode"), "OK")) { gone(); return 0; }
  if (write(stub, "+", 1) < 0) { gone(); return 0; }
  if (!path) {
    const char *r = ask("qXfer:libraries:read::0,7f0"), *name = strstr(r, "name=\"");
    if (name) { name += 6; path = strndup(name, strcspn(name, "\"")); }
  }
  ask("?");
  took_stop();
  if (stop.kind != 'T') { report(0); return 0; }
  for (int i = 0; i < nbps; i++) sync_bp(&bps[i], 1);
  return 1;
}

/* The stop point a breakpoint asked for as `spec` goes to: a line (N, file:N), a function, or nothing (where it is). -1 with why not said. */
static int find_place(const char *spec) {
  const char *colon = strrchr(spec, ':'), *file = NULL;
  char name[256];
  unsigned line = 0;
  if (!nplaces) { printf("%s has no debugging information this debugger reads: build it with ossys-cc -ossys-debug (or clang -g inside OSSys).\n", path ? path : "The program"); return -1; }
  if (!*spec) {
    if (!live || !frame_func(sel)) { puts("No default place: say a line or a function."); return -1; }
    file = files[rows[frame_row(sel)].file]; line = rows[frame_row(sel)].line;
  } else if (colon) { snprintf(name, sizeof name, "%.*s", (int)(colon - spec), spec); file = name; line = (unsigned)strtoul(colon + 1, NULL, 10); }
  else if (isdigit((unsigned char)*spec)) { line = (unsigned)strtoul(spec, NULL, 10); file = list_file ? list_file : func_named("main") && row_at(func_named("main"), func_named("main")->low) >= 0 ? files[rows[row_at(func_named("main"), func_named("main")->low)].file] : NULL; }
  else {
    struct func *f = func_named(spec);
    if (!f) { printf("Function \"%s\" not defined.\n", spec); return -1; }
    for (int i = 0; i < nplaces; i++) if (places[i].addr >= f->low && places[i].addr < f->high) return i;
    printf("Function \"%s\" has no statement to stop at.\n", spec);
    return -1;
  }
  if (!file || !line) { puts("No such line: say file:line."); return -1; }
  // The line's first stop point; with none, the next line of the file that has one.
  int best = -1;
  for (int i = 0; i < nplaces; i++) {
    const struct row *r = &rows[places[i].row];
    const char *f = files[r->file];
    if (strcmp(f, file) && strcmp(base_name(f), base_name(file))) continue;
    if (r->line < line) continue;
    if (best < 0 || r->line < rows[places[best].row].line) best = i;
  }
  if (best < 0) printf("No line %u in \"%s\" has code.\n", line, base_name(file));
  return best;
}

static void describe(unsigned addr, char *to, size_t n) {
  struct func *f = func_at(addr);
  int row = f ? row_at(f, addr) : -1;
  if (row < 0) snprintf(to, n, "0x%x", addr); else snprintf(to, n, "%s at %s:%u", f->name, base_name(files[rows[row].file]), rows[row].line);
}

// ---- Stepping by line ---------------------------------------------------------------------------------------

/* A frame: the stack's depth and the frame's base (0: not known). */
struct fid { int depth; unsigned base; };
static struct fid fid_of(int i) { return (struct fid){ depth - i, frame_base(i) }; }
/* Whether the stack shown is only its innermost part (Firefox shows 128 frames at most): its outermost frame with
   debugging information is then not main, and the depth says nothing of how far down a frame is. */
static int cut(void) {
  for (int i = depth - 1; depth >= 100 && i >= 0; i--) { struct func *f = frame_func(i); if (f) return strcmp(f->name, "main") != 0; }
  return 0;
}
/* Whether frame `a` is inside `b` (called from it, however far down): by their bases where both are known (the
   stack grows down), else by depth; of two at one base (a function with no frame of its own has its caller's), by
   depth where the whole stack is shown. */
static int deeper(struct fid a, struct fid b) {
  if (a.base && b.base && (a.base != b.base || cut())) return a.base < b.base;
  return a.depth > b.depth;
}

/* Runs until the innermost frame is no longer inside `ref`: stop points on every statement of the function `ref`
   is a frame of, and each stop looked at (a deeper call of the same function goes on). Returns 1 when it has come
   back (or to a breakpoint of the user's on the way: `*user`), 0 when the program stopped for another reason. */
static int run_out(struct fid ref, int *user) {
  static unsigned temps[TEMPS];
  int ntemps = 0, back = 0;
  unsigned who = tid;
  struct func *set = NULL;
  *user = 0;
  for (;;) {
    // The frame to come back to, as the stack shows it now.
    int k = -1;
    if (ref.base) for (int i = 1; i < depth && i < 64; i++) if (frame_base(i) == ref.base) { k = i; break; }
    if (k < 0 && depth - ref.depth > 0 && depth - ref.depth < depth) k = depth - ref.depth;
    struct func *f = k > 0 ? frame_func(k) : NULL;
    if (f != set) {
      for (int i = 0; i < ntemps; i++) ask("z0,%llx,1", (unsigned long long)(OBJECT | (code + temps[i])));
      ntemps = 0; set = f;
      for (int i = 0; f && i < nplaces; i++) if (places[i].addr >= f->low && places[i].addr < f->high && !bp_at(places[i].addr)) {
        if (ntemps == TEMPS) { for (int j = 0; j < ntemps; j++) ask("z0,%llx,1", (unsigned long long)(OBJECT | (code + temps[j]))); ntemps = 0; set = f = NULL; break; }
        if (!strcmp(ask("Z0,%llx,1", (unsigned long long)(OBJECT | (code + places[i].addr))), "OK")) temps[ntemps++] = places[i].addr;
      }
    }
    // (Where the function is not known, or is too long: a statement at a time.)
    resume_for(who, f ? 'c' : 's');
    if (stop.kind != 'T' || stop.sig != SIGTRAP) break;
    if (tid != who) { back = 1; *user = 1; break; }
    if (!deeper(fid_of(0), ref)) { back = 1; break; }
    if (bp_at(pcs[0]) && (stop.why == 1 || !f)) { back = 1; *user = 1; break; }
  }
  for (int i = 0; live && i < ntemps; i++) ask("z0,%llx,1", (unsigned long long)(OBJECT | (code + temps[i])));
  return back;
}

/* `step` (into calls) and `next` (over them): on to another line. */
static void step(int over) {
  struct fid from = fid_of(0);
  struct func *f0 = frame_func(0);
  int row0 = frame_row(0), user = 0;
  unsigned line0 = row0 >= 0 ? rows[row0].line : 0, who = tid;
  for (;;) {
    resume_for(who, 's');
    if (stop.kind != 'T' || stop.sig != SIGTRAP || tid != who) { report(1); return; }
    struct fid now = fid_of(0);
    if (deeper(now, from)) {
      // (A call gone into, at a breakpoint of the user's: that is where it stops.)
      if (bp_at(pcs[0])) { stop.why = 1; report(1); return; }
      if (!over || !f0) break;
      if (!run_out(from, &user)) { report(1); return; }
      if (user) { stop.why = 1; report(1); return; }
      now = fid_of(0);
    }
    if (bp_at(pcs[0]) && stop.why == 1) { report(1); return; }
    if (deeper(from, now) || frame_func(0) != f0) break;
    int row = frame_row(0);
    if (row < 0 || rows[row].line != line0) break;
  }
  stop.why = 2;
  report(frame_func(0) != f0 || deeper(fid_of(0), from) || deeper(from, fid_of(0)));
}

static void finish(void) {
  struct func *f = frame_func(0), *caller = depth > 1 ? frame_func(1) : NULL;
  int user = 0, to = 1;
  // (From code without debugging information: out to the nearest frame that has some.)
  if (!f) { to = 0; while (to < depth && !frame_func(to)) to++; }
  if (to >= depth || (f && !caller && (!strcmp(f->name, "main") || depth < 2))) { puts("\"finish\" is not meaningful in the outermost frame."); return; }
  if (f) { fputs("Run till exit from ", stdout); where(0, 1, "#0  "); }
  struct fid ref = fid_of(to);
  if (!run_out(ref, &user)) { report(1); return; }
  if (user) stop.why = 1; else stop.why = 2;
  report(1);
}

// ---- Commands -----------------------------------------------------------------------------------------------

static void on_interrupt(int sig) { (void)sig; interrupted = 1; }

static const char HELP[] =
  "break [file:]line | function   stop there (b)          delete [n]        remove a breakpoint, or all (d)\n"
  "info breakpoints               list them               info locals       the frame's variables\n"
  "run                            start, or start again   continue          go on (c)\n"
  "next                           a line, over calls (n)  step              a line, into calls (s)\n"
  "finish                         out of this function    backtrace [n]     the call stack (bt, where)\n"
  "frame n | up | down            choose a frame          print expression  a variable, a.b, p->b, a[3], *p, &a (p)\n"
  "list [line | function]         the source (l)          x/<n>x address    n words of memory\n"
  "info threads                   the threads             thread n          look at one, and step it (t)\n"
  "kill                           end the program         quit              leave (q)\n"
  "Ctrl-C stops the running program. An empty line repeats next, step, continue, finish, list, up and down.\n";

static int need_live(void) { if (!live) puts("The program is not being run."); return live; }
static int need_stops(void) {
  if (!need_live()) return 0;
  if (stopless) { puts("This program has no steps and no breakpoints: they are put into a program as it starts, and it was not started with OSSYS_DEBUGGABLE=1. continue, Ctrl-C, backtrace, print and x work."); return 0; }
  if (!ran) { puts("The program has not started: run."); return 0; }
  return 1;
}

static void backtrace(int most) {
  int n = 0, top = 0;
  if (!need_live()) return;
  for (int i = 0; i < depth; i++) if (frame_func(i)) top = i + 1;
  for (int i = 0; i < top && (most <= 0 || n < most); i++, n++) {
    char before[32];
    snprintf(before, sizeof before, "#%d  ", i);
    struct func *f = frame_func(i);
    int row = frame_row(i);
    if (!f || row < 0) { printf("%s0x%x in ?? ()\n", before, pcs[i]); continue; }
    printf("%s%s ", before, f->name); show_args(i); printf(" at %s:%u\n", base_name(files[rows[row].file]), rows[row].line);
  }
  if (!top) puts("No frame with debugging information.");
  else if (most <= 0 || n < most) {
    struct func *last = frame_func(top - 1);
    if (top == depth && last && cut()) printf("(The %d innermost frames: the callers beyond them are not shown by the engine or the stub.)\n", depth);
  }
}

/* The threads, or (`which`) the choice of one. */
static void threads(unsigned which) {
  static char all[sizeof pkt];
  unsigned was = tid;
  int found = 0, frame = sel;
  if (!need_live()) return;
  if (which == was) { printf("[Thread %u (%s) is the one looked at]\n", was, thread_name(was)); return; }
  snprintf(all, sizeof all, "%s", ask("qfThreadInfo"));
  for (char *at = all; *at == 'm' || *at == ',';) {
    unsigned t = (unsigned)strtoul(at + 1, &at, 16);
    char before[100];
    if (which && t != which) continue;
    found = 1;
    snprintf(before, sizeof before, "%c %-5u %-16s ", t == was ? '*' : ' ', t, thread_name(t));
    if (which) snprintf(before, sizeof before, "[Thread %u (%s)]\n", t, thread_name(t));
    choose(t);
    for (sel = 0; sel < depth && !frame_func(sel);) sel++;
    if (sel == depth) { sel = 0; printf("%s(no frame with debugging information)\n", before); }
    else if (which) { fputs(before, stdout); snprintf(before, sizeof before, "#%d  ", sel); where(sel, 1, before); }
    else { int row = frame_row(sel); printf("%s%s%s ", before, sel ? "in a call from " : "", frame_func(sel)->name); show_args(sel); if (row >= 0) printf(" at %s:%u", base_name(files[rows[row].file]), rows[row].line); putchar('\n'); }
  }
  if (which && found) told_tid = tid;
  else if (!which) { choose(was); sel = frame; }
  if (which && !found) printf("There is no thread %u: info threads lists them.\n", which);
}

static void list(const char *arg) {
  size_t len;
  if (*arg) {
    int at = find_place(arg);
    if (at < 0) return;
    list_file = files[rows[places[at].row].file]; list_line = rows[places[at].row].line;
    if (isdigit((unsigned char)*arg) || strchr(arg, ':')) list_line = (unsigned)strtoul(strchr(arg, ':') ? strrchr(arg, ':') + 1 : arg, NULL, 10);
  }
  if (!list_file) { struct func *m = func_named("main"); int row = m ? row_at(m, m->low) : -1; if (row < 0) { puts("No source file is known: say list function."); return; } list_file = files[rows[row].file]; list_line = rows[row].line; }
  unsigned from = list_line > 5 ? list_line - 5 : 1, shown = 0;
  for (unsigned l = from; l < from + 10; l++) { const char *text = source_line(list_file, l, &len); if (!text) break; printf("%u\t%.*s\n", l, (int)len, text); shown++; }
  if (!shown && source) printf("Line %u is past the end of %s.\n", from, base_name(list_file));
  else if (!shown) printf("%s: the source file is not here (it is read from where the program's file says it was compiled, or from this directory).\n", list_file);
  list_line = from + 10 + 5;
}

static void examine(const char *arg) {
  // x/<n>x address: n words of four bytes.
  unsigned n = 1, addr = 0, type = 0;
  char *end;
  if (*arg == '/') { n = (unsigned)strtoul(arg + 1, &end, 10); if (end == arg + 1) n = 1; while (isalpha((unsigned char)*end)) end++; arg = end; }
  while (*arg == ' ') arg++;
  if (!need_live()) return;
  if (*arg == '&') { if (!eval(arg + 1, &type, &addr)) return; }
  else if (isdigit((unsigned char)*arg)) addr = (unsigned)strtoul(arg, NULL, 0);
  else if (*arg) {
    if (!eval(arg, &type, &addr)) return;
    struct type *t = plain(type);
    // (A pointer's or a number's value is the address; an array or a structure is examined where it is.)
    if (t && t->tag != T_ARRAY && t->tag != T_STRUCT && t->tag != T_UNION) { unsigned v = 0; if (peek(addr, &v, t->tag == T_POINTER ? 4 : t->size > 4 ? 4 : t->size) == 0) { printf("Cannot read memory at 0x%x.\n", addr); return; } addr = v; }
  } else { puts("x/<n>x address"); return; }
  if (n > 4096) n = 4096;
  for (unsigned i = 0; i < n; i++) {
    unsigned word = 0;
    if (peek(addr + 4 * i, &word, 4) != 4) { printf("%sCannot read memory at 0x%x.\n", i % 4 ? "\n" : "", addr + 4 * i); return; }
    if (i % 4 == 0) printf("0x%x:", addr + 4 * i);
    printf("\t0x%08x%s", word, i % 4 == 3 || i + 1 == n ? "\n" : "");
  }
}

static void print(const char *arg) {
  static int count;
  unsigned type, addr;
  int amp = *arg == '&';
  if (!*arg) { puts("print expression"); return; }
  if (!eval(arg + amp, &type, &addr)) return;
  printf("$%d = ", ++count);
  if (amp) { char name[200]; type_name(type, name, sizeof name); printf("(%s *) 0x%x", name, addr); } else show(type, addr, 0);
  putchar('\n');
}

static void locals(void) {
  struct func *f = need_live() ? frame_func(sel) : NULL;
  int shown = 0;
  if (!live) return;
  if (!f) { puts("No frame with debugging information is selected."); return; }
  for (int i = f->nvars - 1; i >= 0; i--) {
    const struct var *v = &f->vars[i];
    unsigned addr;
    if (v->param || pcs[sel] < v->lo || pcs[sel] >= v->hi || find_var(v->name, sel) != v) continue;
    shown++;
    if (!var_addr(v, sel, &addr, 1)) { printf("%s = <somewhere this debugger does not read>\n", v->name); continue; }
    printf("%s = ", v->name); show(v->type, addr, 1); putchar('\n');
  }
  if (!shown) puts("No locals.");
}

/* One command: 0 to leave. */
static int command(char *line) {
  static char last[64];
  char *arg;
  while (*line == ' ' || *line == '\t') line++;
  for (size_t n = strlen(line); n && isspace((unsigned char)line[n - 1]);) line[--n] = 0;
  if (!*line) { if (!*last) return 1; line = last; }
  // (x/4x: the slash ends the command's name.)
  size_t n = strcspn(line, " \t/");
  char name[32];
  snprintf(name, sizeof name, "%.*s", (int)(n < sizeof name - 1 ? n : sizeof name - 1), line);
  arg = line + n;
  while (*arg == ' ' || *arg == '\t') arg++;
#define IS(full, least) (strlen(name) >= (size_t)(least) && !strncmp(name, full, strlen(name)))
  int repeat = 0;
  if (IS("quit", 1)) return 0;
  else if (IS("help", 1)) fputs(HELP, stdout);
  else if (IS("break", 1) || !strcmp(name, "br")) {
    int at = stopless && !need_stops() ? -1 : find_place(arg);
    if (at >= 0) {
      char text[300];
      struct bp *b = bp_at(places[at].addr);
      describe(places[at].addr, text, sizeof text);
      if (b) printf("Breakpoint %d is already at %s.\n", b->num, text);
      else { MORE(bps, nbps); bps[nbps] = (struct bp){ next_bp++, places[at].addr }; printf("Breakpoint %d: %s.\n", bps[nbps].num, text); if (live) sync_bp(&bps[nbps], 1); nbps++; }
    }
  }
  else if (IS("delete", 1)) {
    int which = *arg ? atoi(arg) : 0, done = 0;
    for (int i = nbps - 1; i >= 0; i--) if (!which || bps[i].num == which) { if (live) sync_bp(&bps[i], 0); memmove(bps + i, bps + i + 1, (size_t)(nbps - i - 1) * sizeof *bps); nbps--; done++; }
    if (which && !done) printf("No breakpoint number %d.\n", which);
  }
  else if (IS("info", 1)) {
    if (!strncmp(arg, "b", 1)) {
      if (!nbps) puts("No breakpoints.");
      else { puts("Num  Where"); for (int i = 0; i < nbps; i++) { char text[300]; describe(bps[i].addr, text, sizeof text); printf("%-4d %s\n", bps[i].num, text); } }
    } else if (!strncmp(arg, "lo", 2)) locals();
    else if (*arg == 't') threads(0);
    else puts("info breakpoints | info locals | info threads");
  }
  else if (IS("run", 1)) {
    if (attached) puts("The program was attached to: continue.");
    else if (live && ran) puts("The program is running already: continue, or kill and then run.");
    else if (live || start()) { told_tid = 0; resume('c'); report(1); }
  }
  else if (IS("continue", 1)) { repeat = 1; if (need_live()) { resume('c'); report(1); } }
  else if (IS("next", 1)) { repeat = 1; if (need_stops()) step(1); }
  else if (IS("step", 1)) { repeat = 1; if (need_stops()) step(0); }
  else if (IS("finish", 3)) { repeat = 1; if (need_stops()) finish(); }
  else if (IS("backtrace", 2) || !strcmp(name, "bt") || !strcmp(name, "where")) backtrace(atoi(arg));
  else if (IS("frame", 1) || !strcmp(name, "up") || !strcmp(name, "down")) {
    if (need_live()) {
      int way = name[0] == 'u' ? 1 : name[0] == 'd' ? -1 : 0, to = way ? sel + way * (*arg ? atoi(arg) : 1) : *arg ? atoi(arg) : sel;
      char before[32];
      repeat = way != 0;
      // (Up and down pass over frames of code without debugging information.)
      while (way && to >= 0 && to < depth && !frame_func(to)) to += way;
      if (to < 0) puts("Bottom (innermost) frame selected; you can't go down.");
      else if (to >= depth || !frame_func(to)) puts(way > 0 ? "Initial frame selected; you can't go up." : "No frame at that level has debugging information.");
      else { sel = to; snprintf(before, sizeof before, "#%d  ", sel); where(sel, 1, before); }
    }
  }
  else if (IS("thread", 1)) { if (atoi(arg) > 0) threads((unsigned)atoi(arg)); else puts("thread n: info threads lists them."); }
  else if (IS("print", 1)) print(arg);
  else if (IS("list", 1)) { repeat = 1; list(arg); if (repeat) arg = ""; }
  else if (!strcmp(name, "x")) examine(arg);
  else if (IS("kill", 1)) {
    if (!live) puts("The program is not being run.");
    else if (attached) { ask("D"); gone(); puts("[Detached: the program runs on]"); }
    else { put("k"); gone(); puts("[Program killed]"); }
  }
  else printf("\"%s\" is not a command of this debugger: help lists them.\n", name);
  if (repeat && line != last) snprintf(last, sizeof last, "%s", IS("list", 1) ? "list" : name);
  else if (!repeat) last[0] = 0;
  return 1;
}

int main(int argc, char **argv) {
  struct sigaction sa;
  char line[1024];
  if (argc < 2 || (!strcmp(argv[1], "-p") && argc < 3)) { fputs("usage: debug program [argument...]\n       debug -p pid [file]\n", stderr); return 2; }
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_interrupt;
  sigaction(SIGINT, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);
  if (!strcmp(argv[1], "-p")) { attached = 1; attach_pid = atoi(argv[2]); attach_file = argc > 3 ? argv[3] : NULL; }
  else program = argv + 1;
  if (!start()) return stub_pid || path ? 1 : 127;
  if (!path || load(path) < 0) printf("%s: its file could not be read as a program of OSSys's own: no lines, functions or variables.\n", path ? path : "The program");
  else {
    read_lines(); read_info();
    // (The program has said why on its own standard error, as it was loaded.)
    const char *points = nplaces || attached ? ask("qOSSysStopPoints") : "";
    int none = !strcmp(points, "0") && !attached;
    stopless = attached && !strcmp(points, "0");
    if (none) nplaces = 0;
    if (none) printf("%s can be stopped at none of its lines: it runs, and shows its signals and memory.\n", path);
    else if (!nplaces) printf("%s has no debugging information this debugger reads (build it with ossys-cc -ossys-debug, or clang -g inside OSSys): it runs, and shows its signals and memory.\n", path);
    else printf("Reading symbols from %s: %d functions, %d statements%s.\n", path, nfuncs, nplaces, skipped ? " (some of its debugging information is of a kind not read)" : "");
  }
  // (An attached program is somewhere already: its stack again, now that its file says where its code is.)
  if (attached) took_stack();
  if (stopless) printf("Attached to process %d: it has no breakpoints and no steps (they are put into a program as it starts, and it was not started with OSSYS_DEBUGGABLE=1); continue, Ctrl-C, backtrace, print and x work.\n", attach_pid);
  else if (attached) printf("Attached to process %d.\n", attach_pid);
  if (attached) report(1);
  for (;;) {
    fputs("(debug) ", stdout);
    fflush(stdout);
    interrupted = 0;
    if (!fgets(line, sizeof line, stdin)) {
      if (errno == EINTR && !feof(stdin)) { clearerr(stdin); errno = 0; putchar('\n'); continue; }
      putchar('\n');
      break;
    }
    if (!command(line)) break;
  }
  if (live) { if (attached) ask("D"); else put("k"); gone(); }
  return 0;
}
