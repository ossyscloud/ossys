// What a library built by Emscripten (Pyodide's wheels) needs from the program that loads it and
// does not find in our C library under the same name or with the same meaning: built into the
// scientific Python (toolchains/ports/python-sci) as the module _ossys_em. The loader binds a
// library's import `X` to `__ossys_em_X` when the program exports one and the library was built
// by Emscripten (packages/personalities/src/dylink.ts).
//
// Emscripten's C library is musl too, for the same 32-bit WebAssembly, so nearly everything agrees:
// open, fcntl and mmap flags, signal numbers, struct tm, dirent, the locale. What does not:
//   - errno: Emscripten numbers errors as WASI does (ENOENT is 44), and its own for the rest;
//   - struct stat: a 32-bit dev_t, blksize_t and blkcnt_t, and the inode last (96 bytes; ours 128);
//   - setjmp and longjmp: compiled by LLVM onto WebAssembly exceptions (the tag __c_longjmp), with
//     three entry points of the C library's that ours (which uses Asyncify) does not have;
//   - small printf variants (integer-only versions, which the full ones do the work of);
//   - __cxa_thread_atexit, which an unthreaded C++ runtime of ours does not carry.
// Also here: the call trampoline CPython uses on Emscripten (_PyEM_TrampolineCall), which calls a
// C function with as many arguments as it takes, since extension modules declare methods with
// fewer parameters than Python passes and WebAssembly traps on the mismatch.
#include "Python.h"
#include <errno.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>

#define EXPORT __attribute__((visibility("default"), used))

// ---- errno ---------------------------------------------------------------------------------------
// The library reads and writes errno through __errno_location, as every musl program does. It is
// given a cell of its own, holding Emscripten's number: on each call, an error our C library has
// set since the last one is translated into the cell and cleared from ours, so a library that sets
// errno to 0, calls something that succeeds, and reads it, reads 0.
static const unsigned char to_em[134] = {
  [EPERM] = 63, [ENOENT] = 44, [ESRCH] = 71, [EINTR] = 27, [EIO] = 29, [ENXIO] = 60, [E2BIG] = 1,
  [ENOEXEC] = 45, [EBADF] = 8, [ECHILD] = 12, [EAGAIN] = 6, [ENOMEM] = 48, [EACCES] = 2, [EFAULT] = 21,
  [EBUSY] = 10, [EEXIST] = 20, [EXDEV] = 75, [ENODEV] = 43, [ENOTDIR] = 54, [EISDIR] = 31, [EINVAL] = 28,
  [ENFILE] = 41, [EMFILE] = 33, [ENOTTY] = 59, [ETXTBSY] = 74, [EFBIG] = 22, [ENOSPC] = 51, [ESPIPE] = 70,
  [EROFS] = 69, [EMLINK] = 34, [EPIPE] = 64, [EDOM] = 18, [ERANGE] = 68, [EDEADLK] = 16,
  [ENAMETOOLONG] = 37, [ENOLCK] = 46, [ENOSYS] = 52, [ENOTEMPTY] = 55, [ELOOP] = 32, [ENOMSG] = 49,
  [EIDRM] = 24, [ENOLINK] = 47, [EPROTO] = 65, [EMULTIHOP] = 36, [EBADMSG] = 9, [EOVERFLOW] = 61,
  [EILSEQ] = 25, [ENOTSOCK] = 57, [EDESTADDRREQ] = 17, [EMSGSIZE] = 35, [EPROTOTYPE] = 67,
  [ENOPROTOOPT] = 50, [EPROTONOSUPPORT] = 66, [EAFNOSUPPORT] = 5, [EADDRINUSE] = 3, [EADDRNOTAVAIL] = 4,
  [ENETDOWN] = 38, [ENETUNREACH] = 40, [ENETRESET] = 39, [ECONNABORTED] = 13, [ECONNRESET] = 15,
  [ENOBUFS] = 42, [EISCONN] = 30, [ENOTCONN] = 53, [ETIMEDOUT] = 73, [ECONNREFUSED] = 14,
  [EHOSTUNREACH] = 23, [EALREADY] = 7, [EINPROGRESS] = 26, [ESTALE] = 72, [EDQUOT] = 19,
  [ECANCELED] = 11, [EOWNERDEAD] = 62, [ENOTRECOVERABLE] = 56,
  // (Those WASI has no number for are Emscripten's own, from 100.)
  [ENOSTR] = 100, [EBFONT] = 101, [EBADSLT] = 102, [EBADRQC] = 103, [ENOANO] = 104, [ENOTBLK] = 105,
  [ECHRNG] = 106, [EL3HLT] = 107, [EL3RST] = 108, [ELNRNG] = 109, [EUNATCH] = 110, [ENOCSI] = 111,
  [EL2HLT] = 112, [EBADE] = 113, [EBADR] = 114, [EXFULL] = 115, [ENODATA] = 116, [ETIME] = 117,
  [ENOSR] = 118, [ENONET] = 119, [ENOPKG] = 120, [EREMOTE] = 121, [EADV] = 122, [ESRMNT] = 123,
  [ECOMM] = 124, [EDOTDOT] = 125, [ENOTUNIQ] = 126, [EBADFD] = 127, [EREMCHG] = 128, [ELIBACC] = 129,
  [ELIBBAD] = 130, [ELIBSCN] = 131, [ELIBMAX] = 132, [ELIBEXEC] = 133, [ERESTART] = 134,
  [ESTRPIPE] = 135, [EUSERS] = 136, [ESOCKTNOSUPPORT] = 137, [EOPNOTSUPP] = 138, [EPFNOSUPPORT] = 139,
  [ESHUTDOWN] = 140, [ETOOMANYREFS] = 141, [EHOSTDOWN] = 142, [EUCLEAN] = 143, [ENOTNAM] = 144,
  [ENAVAIL] = 145, [EISNAM] = 146, [EREMOTEIO] = 147, [ENOMEDIUM] = 148, [EMEDIUMTYPE] = 149,
  [ENOKEY] = 150, [EKEYEXPIRED] = 151, [EKEYREVOKED] = 152, [EKEYREJECTED] = 153, [ERFKILL] = 154,
  [EHWPOISON] = 155, [EL2NSYNC] = 156,
};
static int em_errno;

static int em_of(int e) { return e > 0 && e < (int)sizeof to_em && to_em[e] ? to_em[e] : e; }
static int ours_of(int e) {
  if (e <= 0) return e;
  for (int i = 1; i < (int)sizeof to_em; i++) if (to_em[i] == e) return i;
  return e;
}

EXPORT int *__ossys_em___errno_location(void) {
  if (errno) { em_errno = em_of(errno); errno = 0; }
  return &em_errno;
}
EXPORT char *__ossys_em_strerror(int e) { return strerror(ours_of(e)); }
EXPORT int __ossys_em_strerror_r(int e, char *buf, size_t len) { return em_of(strerror_r(ours_of(e), buf, len)); }
EXPORT void __ossys_em_perror(const char *s) {
  // (perror reads errno: the library's, if it has read errno since our C library last set it.)
  if (!errno && em_errno) errno = ours_of(em_errno);
  perror(s);
}

// ---- struct stat ---------------------------------------------------------------------------------
struct em_timespec { int64_t sec; int32_t nsec, pad; };
struct em_stat {
  uint32_t dev, mode, nlink, uid, gid, rdev;
  int64_t size;
  int32_t blksize, blocks;
  struct em_timespec atim, mtim, ctim;
  uint64_t ino;
};
_Static_assert(sizeof(struct em_stat) == 96, "Emscripten's struct stat is 96 bytes");
_Static_assert(__builtin_offsetof(struct em_stat, atim) == 40, "st_atim at 40");

static int em_stat_from(int r, const struct stat *s, struct em_stat *out) {
  if (r != 0) return r;
  *out = (struct em_stat){
    .dev = (uint32_t)s->st_dev, .mode = s->st_mode, .nlink = s->st_nlink, .uid = s->st_uid, .gid = s->st_gid,
    .rdev = (uint32_t)s->st_rdev, .size = s->st_size, .blksize = s->st_blksize, .blocks = (int32_t)s->st_blocks,
    .atim = { s->st_atim.tv_sec, (int32_t)s->st_atim.tv_nsec, 0 },
    .mtim = { s->st_mtim.tv_sec, (int32_t)s->st_mtim.tv_nsec, 0 },
    .ctim = { s->st_ctim.tv_sec, (int32_t)s->st_ctim.tv_nsec, 0 },
    .ino = s->st_ino,
  };
  return 0;
}
EXPORT int __ossys_em_stat(const char *path, struct em_stat *out) { struct stat s; return em_stat_from(stat(path, &s), &s, out); }
EXPORT int __ossys_em_lstat(const char *path, struct em_stat *out) { struct stat s; return em_stat_from(lstat(path, &s), &s, out); }
EXPORT int __ossys_em_fstat(int fd, struct em_stat *out) { struct stat s; return em_stat_from(fstat(fd, &s), &s, out); }
EXPORT int __ossys_em_fstatat(int dir, const char *path, struct em_stat *out, int flags) {
  struct stat s;
  return em_stat_from(fstatat(dir, path, &s, flags), &s, out);
}

// ---- printf's small variants (integer-only: the full ones do their work) --------------------------
EXPORT int __ossys_em_iprintf(const char *f, ...) { va_list a; va_start(a, f); int r = vprintf(f, a); va_end(a); return r; }
EXPORT int __ossys_em___small_printf(const char *f, ...) { va_list a; va_start(a, f); int r = vprintf(f, a); va_end(a); return r; }
EXPORT int __ossys_em_fiprintf(FILE *o, const char *f, ...) { va_list a; va_start(a, f); int r = vfprintf(o, f, a); va_end(a); return r; }
EXPORT int __ossys_em___small_fprintf(FILE *o, const char *f, ...) { va_list a; va_start(a, f); int r = vfprintf(o, f, a); va_end(a); return r; }
EXPORT int __ossys_em_siprintf(char *s, const char *f, ...) { va_list a; va_start(a, f); int r = vsprintf(s, f, a); va_end(a); return r; }
EXPORT int __ossys_em___small_sprintf(char *s, const char *f, ...) { va_list a; va_start(a, f); int r = vsprintf(s, f, a); va_end(a); return r; }
EXPORT int __ossys_em_sniprintf(char *s, size_t n, const char *f, ...) { va_list a; va_start(a, f); int r = vsnprintf(s, n, f, a); va_end(a); return r; }
EXPORT int __ossys_em___small_snprintf(char *s, size_t n, const char *f, ...) { va_list a; va_start(a, f); int r = vsnprintf(s, n, f, a); va_end(a); return r; }
EXPORT int __ossys_em___small_vfprintf(FILE *o, const char *f, va_list a) { return vfprintf(o, f, a); }
EXPORT int __ossys_em___small_vsnprintf(char *s, size_t n, const char *f, va_list a) { return vsnprintf(s, n, f, a); }

// ---- C++ ------------------------------------------------------------------------------------------
// (One thread: a thread_local's destructor runs when the process ends.)
int __cxa_atexit(void (*)(void *), void *, void *);
EXPORT int __ossys_em___cxa_thread_atexit(void (*dtor)(void *), void *obj, void *dso) { return __cxa_atexit(dtor, obj, dso); }

// (This Python cannot start a thread: a library sizing a pool of them by the processors there are,
// as scipy.fft's does, is told there is one, as Emscripten without threads tells it.)
EXPORT unsigned __ossys_em__ZNSt3__26thread20hardware_concurrencyEv(void) { return 1; }
EXPORT long __ossys_em_sysconf(int name) {
  return name == _SC_NPROCESSORS_ONLN || name == _SC_NPROCESSORS_CONF ? 1 : sysconf(name);
}

// ---- Fortran ---------------------------------------------------------------------------------------
// (f2c's run-time library, in libopenblas, has a main() that calls the Fortran program's MAIN__: never
// called in a library, but imported.)
EXPORT int __ossys_em_MAIN__(void) { abort(); }

// ---- setjmp and longjmp on WebAssembly exceptions --------------------------------------------------
// LLVM compiles a function that calls setjmp so that it records, in the jmp_buf, which call of the
// function it is and which label to come back to (__wasm_setjmp); longjmp throws the tag
// __c_longjmp carrying {jmp_buf, value} (__wasm_longjmp), and every such function catches it and
// asks whether the jmp_buf is one of its own (__wasm_setjmp_test, which gives the label, or 0 for
// "not mine: throw it on"). A jmp_buf is at least this big in any C library.
// The tag is the program's to define (the compiler only refers to it): one, exported, which every
// library's catch of a longjmp names.
__asm__(".globl __c_longjmp\n.tagtype __c_longjmp i32\n__c_longjmp:\n");
struct wasm_jmp_buf { void *call; uint32_t label; };
static struct { void *env; int value; } longjmp_args;

EXPORT void __wasm_setjmp(void *env, uint32_t label, void *call) {
  struct wasm_jmp_buf *jb = env;
  jb->call = call;
  jb->label = label;
}
EXPORT uint32_t __wasm_setjmp_test(void *env, void *call) {
  struct wasm_jmp_buf *jb = env;
  return jb->call == call ? jb->label : 0;
}
EXPORT _Noreturn void __wasm_longjmp(void *env, int value) {
  longjmp_args.env = env;
  longjmp_args.value = value ? value : 1;
  __builtin_wasm_throw(1, &longjmp_args);
}

// ---- The call trampoline ----------------------------------------------------------------------------
// How many parameters the function at a table index takes, as the engine knows it (the personality's
// ossys.fn_params: -1 if there is none there). Kept here once known: table slots are never reused.
__attribute__((import_module("ossys"), import_name("fn_params"))) int __ossys_fn_params(void *fn);
static unsigned char *params;
static size_t params_len;

typedef PyObject *(*call0)(void);
typedef PyObject *(*call1)(PyObject *);
typedef PyObject *(*call2)(PyObject *, PyObject *);

PyObject *_PyEM_TrampolineCall(PyCFunctionWithKeywords func, PyObject *self, PyObject *args, PyObject *kw) {
  size_t at = (size_t)(uintptr_t)func;
  int n = at < params_len ? params[at] - 1 : -1;
  if (n < 0) {
    n = __ossys_fn_params((void *)func);
    if (n >= 0 && n < 255) {
      if (at >= params_len) {
        size_t len = params_len ? params_len : 4096;
        while (len <= at) len *= 2;
        unsigned char *more = realloc(params, len);
        if (more) { memset(more + params_len, 0, len - params_len); params = more; params_len = len; }
      }
      if (at < params_len) params[at] = (unsigned char)(n + 1);
    }
  }
  switch (n) {
    case 3: return func(self, args, kw);
    case 2: return ((call2)func)(self, args);
    case 1: return ((call1)func)(self);
    case 0: return ((call0)func)();
  }
  PyErr_SetString(PyExc_SystemError, n < 0 ? "Handler is not a function" : "Handler takes too many arguments");
  return NULL;
}

// ---- The module ------------------------------------------------------------------------------------
static struct PyModuleDef module = { PyModuleDef_HEAD_INIT, "_ossys_em", "Emscripten-built extension modules' compatibility layer (OSSys)", -1, NULL };
PyMODINIT_FUNC PyInit__ossys_em(void) { return PyModule_Create(&module); }
