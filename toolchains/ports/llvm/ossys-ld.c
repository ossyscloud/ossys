// ossys-ld: the linker that clang, clang++ and flang inside OSSys run (clang.cfg and flang.cfg say
// -fuse-ld=<CFGDIR>/../libexec/ossys-ld). It runs wasm-ld, and does for a program built with -pthread or with
// C++ exceptions what ossys-cc and ossys-c++ do outside, which a configuration file cannot: it cannot say
// "only with -pthread".
//
//   - Threads: clang's driver gives the linker --shared-memory when it was given -pthread. The program is then
//     linked against the threaded C library, libc++ and compiler-rt (/usr/lib/ossys-sysroot/lib/threads, in
//     place of lib), imports its memory with the whole 32-bit space as its maximum, exports __tls_base, and is
//     given the custom section "ossys.memory" that tells the personality how large to make that memory (as
//     toolchains/musl/memory-section.ts does after ossys-cc links: two little-endian u32s, the initial and the
//     maximum size in 64 KiB pages).
//   - Exceptions (clang++ -fexceptions -fwasm-exceptions): an object that throws or catches names the tag
//     __cpp_exception. Then libc++ and libc++abi are taken from lib/eh (lib/threads/eh with threads), with
//     -lunwind, and the tag is exported (the personality knows such a program by it).
//   - OpenMP (clang -fopenmp, flang -fopenmp): an object compiled so calls the runtime, whose functions are
//     named __kmpc_*. clang's WebAssembly tool chain adds neither the runtime nor threads for -fopenmp, so
//     such a program is linked with threads whether or not -pthread was given, and every program with
//     threads is given -lomp (lib/threads/libomp.a, toolchains/ports/openmp; an archive, so nothing is taken
//     from it unless the program calls it), and a Fortran one flang-rt's threaded flavour (lib/flang/threads).
//   - Loops for the graphics card (flang -foffload=webgpu): an object with them names ossys_offload_*. Such a
//     program is linked with threads, libossys_offload.a (offload/) and libwebgpu.a.
//     The objects must have been compiled with atomics, which no linker can make up: clang.cfg and flang.cfg
//     give every compile atomics and bulk memory, so objects made inside OSSys have them; an object made
//     elsewhere without them (ossys-cc without -pthread) is refused by wasm-ld, and ossys-ld then says so.
//
// Otherwise it is wasm-ld, run in its place. Nothing else is changed: no loop checks and no Asyncify, as
// for every program built inside OSSys (toolchains/ports/llvm/NOTES.md, "A cc inside OSSys").
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int ends_with(const char *s, const char *tail) {
  size_t a = strlen(s), b = strlen(tail);
  return a >= b && strcmp(s + a - b, tail) == 0;
}

static char *cat(const char *a, const char *b) {
  char *s = malloc(strlen(a) + strlen(b) + 1);
  if (!s) { perror("ossys-ld"); exit(1); }
  strcpy(s, a);
  strcat(s, b);
  return s;
}

static unsigned char *slurp(const char *path, size_t *size) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  size_t cap = 1 << 16, len = 0;
  unsigned char *buf = malloc(cap);
  for (;;) {
    if (len == cap) buf = realloc(buf, cap *= 2);
    if (!buf) { fclose(f); return NULL; }
    size_t n = fread(buf + len, 1, cap - len, f);
    if (n == 0) break;
    len += n;
  }
  fclose(f);
  *size = len;
  return buf;
}

// The arguments, with any @file (a response file, which clang writes for a long command line) read in:
// words separated by white space, with double and single quotes and backslashes as clang writes them.
static char **words;
static int nwords, capwords;
static void add_word(char *w) {
  if (nwords + 1 >= capwords) {
    capwords = capwords ? capwords * 2 : 64;
    words = realloc(words, capwords * sizeof *words);
    if (!words) { perror("ossys-ld"); exit(1); }
  }
  words[nwords++] = w;
  words[nwords] = NULL;
}
static void add_arg(const char *arg) {
  if (arg[0] != '@') { add_word(strdup(arg)); return; }
  size_t size;
  unsigned char *text = slurp(arg + 1, &size);
  if (!text) { add_word(strdup(arg)); return; }
  char *w = malloc(size + 1);
  size_t i = 0, n = 0;
  int in = 0, quote = 0;
  while (i < size) {
    char c = text[i++];
    if (quote) {
      if (c == quote) quote = 0;
      else if (c == '\\' && quote == '"' && i < size) w[n++] = text[i++];
      else w[n++] = c;
    } else if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
      if (in) { w[n] = 0; add_word(strdup(w)); n = 0; in = 0; }
    } else {
      in = 1;
      if (c == '"' || c == '\'') quote = c;
      else if (c == '\\' && i < size) w[n++] = text[i++];
      else w[n++] = c;
    }
  }
  if (in) { w[n] = 0; add_word(strdup(w)); }
  free(w);
  free(text);
}

// What an object names: the exception tag (THROWS), OpenMP's runtime (OPENMP), that of loops for the graphics card (OFFLOAD).
enum { THROWS = 1, OPENMP = 2, OFFLOAD = 4 };
static int names(const char *path) {
  if (!ends_with(path, ".o") && !ends_with(path, ".obj")) return 0;
  size_t size;
  unsigned char *b = slurp(path, &size);
  if (!b) return 0;
  static const char tag[] = "__cpp_exception", kmpc[] = "__kmpc_", offload[] = "ossys_offload_";
  int found = 0;
  for (size_t i = 0; found != (THROWS | OPENMP | OFFLOAD) && i + sizeof kmpc - 1 <= size; i++) {
    if (b[i] == 'o' && i + sizeof offload - 1 <= size && memcmp(b + i, offload, sizeof offload - 1) == 0) found |= OFFLOAD;
    if (b[i] != '_' || b[i + 1] != '_') continue;
    if (i + sizeof tag - 1 <= size && memcmp(b + i, tag, sizeof tag - 1) == 0) found |= THROWS;
    else if (memcmp(b + i, kmpc, sizeof kmpc - 1) == 0) found |= OPENMP;
  }
  free(b);
  return found;
}

static int leb(const unsigned char *b, size_t end, size_t *at, uint32_t *out) {
  uint32_t v = 0;
  for (int shift = 0; *at < end && shift < 35; shift += 7) {
    unsigned char c = b[(*at)++];
    v |= (uint32_t)(c & 0x7f) << shift;
    if (!(c & 0x80)) { *out = v; return 0; }
  }
  return -1;
}
static size_t put_leb(unsigned char *o, uint32_t v) {
  size_t n = 0;
  do { unsigned char c = v & 0x7f; v >>= 7; o[n++] = v ? c | 0x80 : c; } while (v);
  return n;
}

// The section ossys.memory, from the limits of the memory the program imports (env.memory).
static int memory_section(const char *path) {
  size_t size;
  unsigned char *b = slurp(path, &size);
  if (!b || size < 8 || memcmp(b, "\0asm", 4) != 0) { fprintf(stderr, "ossys-ld: %s is not a WebAssembly program\n", path); return -1; }
  static const char name[] = "ossys.memory";
  uint32_t initial = 0, maximum = 65536;
  int found = 0;
  char *tmp = cat(path, ".ossys-ld");
  FILE *out = fopen(tmp, "wb");
  if (!out) { perror(tmp); return -1; }
  fwrite(b, 1, 8, out);
  for (size_t at = 8; at < size;) {
    size_t start = at + 1;
    uint32_t len;
    if (leb(b, size, &start, &len) || start + len > size) goto bad;
    size_t end = start + len;
    if (b[at] == 0) {
      size_t p = start;
      uint32_t n;
      if (!leb(b, end, &p, &n) && n == sizeof name - 1 && p + n <= end && memcmp(b + p, name, n) == 0) { at = end; continue; }
    }
    if (b[at] == 2) {
      size_t p = start;
      uint32_t count, n;
      if (leb(b, end, &p, &count)) goto bad;
      while (count-- > 0) {
        size_t mod, field;
        uint32_t modlen, fieldlen;
        if (leb(b, end, &p, &modlen)) goto bad;
        mod = p; p += modlen;
        if (leb(b, end, &p, &fieldlen)) goto bad;
        field = p; p += fieldlen;
        if (p >= end) goto bad;
        unsigned char kind = b[p++];
        if (kind == 0) { if (leb(b, end, &p, &n)) goto bad; }
        else if (kind == 1) { p++; unsigned char flags = b[p++]; if (leb(b, end, &p, &n)) goto bad; if ((flags & 1) && leb(b, end, &p, &n)) goto bad; }
        else if (kind == 2) {
          unsigned char flags = b[p++];
          uint32_t lo, hi = 65536;
          if (leb(b, end, &p, &lo)) goto bad;
          if ((flags & 1) && leb(b, end, &p, &hi)) goto bad;
          if (modlen == 3 && memcmp(b + mod, "env", 3) == 0 && fieldlen == 6 && memcmp(b + field, "memory", 6) == 0) {
            initial = lo; maximum = hi; found = 1;
          }
        } else if (kind == 3) p += 2;
        else if (kind == 4) { p++; if (leb(b, end, &p, &n)) goto bad; }
        else goto bad;
      }
    }
    fwrite(b + at, 1, end - at, out);
    at = end;
  }
  if (!found) {
    fprintf(stderr, "ossys-ld: %s does not import its memory\n", path);
    fclose(out); unlink(tmp); free(b); return -1;
  }
  unsigned char body[32], head[8];
  size_t n = put_leb(body, sizeof name - 1);
  memcpy(body + n, name, sizeof name - 1); n += sizeof name - 1;
  for (int i = 0; i < 4; i++) body[n++] = initial >> (8 * i);
  for (int i = 0; i < 4; i++) body[n++] = maximum >> (8 * i);
  head[0] = 0;
  size_t h = 1 + put_leb(head + 1, n);
  fwrite(head, 1, h, out);
  fwrite(body, 1, n, out);
  free(b);
  struct stat st;
  int mode = stat(path, &st) == 0 ? st.st_mode & 07777 : 0755;
  if (fclose(out) != 0 || chmod(tmp, mode) != 0 || rename(tmp, path) != 0) { perror(path); unlink(tmp); return -1; }
  return 0;
bad:
  fprintf(stderr, "ossys-ld: %s is not a WebAssembly program it can read\n", path);
  fclose(out); unlink(tmp); free(b); return -1;
}

int main(int argc, char **argv) {
  // wasm-ld is beside clang: <prefix>/bin/wasm-ld for <prefix>/libexec/ossys-ld.
  const char *self = argv[0];
  const char *slash = strrchr(self, '/');
  char *ld;
  if (slash) {
    char *dir = strndup(self, slash - self);
    ld = cat(dir, "/../bin/wasm-ld");
  } else ld = strdup("/usr/bin/wasm-ld");

  add_word("wasm-ld");
  for (int i = 1; i < argc; i++) add_arg(argv[i]);
  int threads = 0, eh = 0, openmp = 0, offload = 0, asked = 0;
  const char *out = "a.out";
  for (int i = 1; i < nwords; i++) {
    if (strcmp(words[i], "--shared-memory") == 0) threads = asked = 1;
    else if (strcmp(words[i], "-o") == 0 && i + 1 < nwords) out = words[i + 1];
    else if (words[i][0] != '-' && (!eh || !openmp || !offload)) {
      int found = names(words[i]);
      eh |= found & THROWS;
      openmp |= (found & OPENMP) != 0;
      offload |= (found & OFFLOAD) != 0;
    }
  }
  // (OpenMP's threads are threads, and WebGPU's helper is one.)
  if (openmp || offload) threads = 1;
  if (!threads && !eh) {
    execv(ld, words);
    fprintf(stderr, "ossys-ld: cannot run %s: %s\n", ld, strerror(errno));
    return 1;
  }

  char **args = calloc(2 * nwords + 14, sizeof *args);
  int n = 0;
  const char *flavour = threads ? "/threads" : "";
  for (int i = 0; i < nwords; i++) {
    char *w = words[i];
    if (strncmp(w, "-L", 2) == 0 && ends_with(w, "/ossys-sysroot/lib")) {
      char *lib = cat(w, flavour);
      if (eh) args[n++] = cat(lib, "/eh");
      args[n++] = lib;
    } else if (threads && strncmp(w, "-L", 2) == 0 && ends_with(w, "/lib/flang")) {
      // (flang-rt's threaded flavour, for a Fortran program with threads: flang.cfg names the other.)
      args[n++] = cat(w, "/threads");
    } else if (threads && ends_with(w, "/ossys-sysroot/lib/crt1.o")) {
      w[strlen(w) - strlen("crt1.o")] = 0;
      args[n++] = cat(w, "threads/crt1.o");
    } else if (threads && ends_with(w, "/libclang_rt.builtins.a")) {
      // (compiler-rt's builtins built with atomics, which a program with shared memory must have throughout.)
      w[strlen(w) - strlen("libclang_rt.builtins.a")] = 0;
      args[n++] = cat(w, "threads/libclang_rt.builtins.a");
    } else args[n++] = w;
  }
  if (threads) {
    if (!asked) args[n++] = "--shared-memory";
    args[n++] = "-lomp";
    if (offload) { args[n++] = "-lossys_offload"; args[n++] = "-lwebgpu"; args[n++] = "-lm"; }
    args[n++] = "--import-memory";
    args[n++] = "--max-memory=4294967296";
    args[n++] = "--export=__tls_base";
  }
  if (eh) {
    args[n++] = "-lunwind";
    args[n++] = "--export-if-defined=__cpp_exception";
  }
  args[n] = NULL;

  pid_t pid;
  int err = posix_spawn(&pid, ld, NULL, NULL, args, environ);
  if (err) { fprintf(stderr, "ossys-ld: cannot run %s: %s\n", ld, strerror(err)); return 1; }
  int status;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR) { perror("ossys-ld"); return 1; }
  if (!WIFEXITED(status)) return 128 + (WIFSIGNALED(status) ? WTERMSIG(status) : 0);
  if (WEXITSTATUS(status) != 0) {
    if (openmp && !asked)
      fprintf(stderr, "ossys-ld: an OpenMP program is a program with threads, and all its objects must be compiled with atomics: clang and flang inside OSSys do so; an object made elsewhere needs -matomics -mbulk-memory (ossys-cc: -pthread)\n");
    return WEXITSTATUS(status);
  }
  if (threads && memory_section(out) != 0) { unlink(out); return 1; }
  return 0;
}
