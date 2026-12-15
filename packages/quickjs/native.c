/* What /bin/qjs has for OSSys, compiled into the interpreter (toolchains/ports/quickjs/build.sh).

   "ossys:native": the bridge between JavaScript and OSSys interface calls, as _ossys is for
   Python. It makes a raw call on a handle and returns the status and the reply's bytes; the
   typed API (lookup, handles, encoding) is the "ossys" module on top, written in TypeScript
   (packages/quickjs/lib).

   The library itself ("ossys", "ossys/abi", "ossys/wimp", "ossys/templates", "ossys/toolbox"): compiled to QuickJS bytecode when
   the port is built, by qjsc of the same version, and kept in the program. A module is read from
   there the first time something imports it, so a script that imports none pays for none. */
#include <string.h>
#include "quickjs.h"
#include "quickjs-libc.h"

__attribute__((import_module("ossys"), import_name("call")))
int __ossys_call(unsigned method, unsigned handle, const void *args, unsigned len);
__attribute__((import_module("ossys"), import_name("reply_size")))
unsigned __ossys_reply_size(void);
__attribute__((import_module("ossys"), import_name("reply_read")))
void __ossys_reply_read(void *out);
__attribute__((import_module("ossys"), import_name("fd_handle")))
int __ossys_fd_handle(int fd);

/* Route b, as the C runtime (packages/c/ossys.c) takes it: a call whose wait the kernel cut short
   because the process is being frozen answers "signalled" (8), with how long it had waited (u32, milliseconds). The
   freeze is taken at a system call that does nothing (qjs has Asyncify throughout, so the engine's frames, its heap and
   the script's are saved with it), and once the process carries on (thawed, or the freeze given up) the call is made
   again, its timeout (where timed() said it is) less the time already waited. The kernel answers so only to a program
   that exports this function. */
#include <sched.h>
#include <stdlib.h>
#define SIGNALLED 8
static uint32_t timed;

/* (In a frame of its own, ended before the freeze, and the reply wiped once read: a freeze that changed nothing
   leaves no trace of how long the call had waited, and the process's memory is as it was before.) */
__attribute__((noinline)) static void shorten(uint8_t *args, size_t len, uint32_t from_end) {
  /* (The reply: how long it had waited, then the method's own answer, which is not wanted here.) */
  uint8_t small[64];
  uint32_t waited = 0, size = __ossys_reply_size();
  uint8_t *said = size < 4 ? NULL : size <= sizeof small ? small : malloc(size);
  if (said) {
    __ossys_reply_read(said);
    memcpy(&waited, said, 4);
    explicit_bzero(said, size);
    if (said != small) free(said);
  }
  if (args && from_end >= 4 && from_end <= len) {
    int32_t t;
    memcpy(&t, args + len - from_end, 4);
    if (t > 0) { t = (uint32_t)t > waited ? t - (int32_t)waited : 0; memcpy(args + len - from_end, &t, 4); }
  }
}

/* Whether a call has a timeout to shorten: a positive one where timed() said it is. */
static int timeout(const uint8_t *args, size_t len, uint32_t from_end) {
  int32_t t = 0;
  if (from_end >= 4 && from_end <= len) memcpy(&t, args + len - from_end, 4);
  return t > 0;
}

__attribute__((noinline, cold, export_name("__ossys_call_signalled"))) void __ossys_call_signalled(uint8_t *args, size_t len, uint32_t from_end) {
  shorten(args, len, from_end);
  sched_yield();
}

/* timed(fromEnd): the next call on a handle (not the kernel core's) has its timeout, an s32 in milliseconds, so many bytes before the end of its arguments. */
static JSValue native_timed(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  if (JS_ToUint32(ctx, &timed, argv[0])) return JS_EXCEPTION;
  return JS_UNDEFINED;
}

/* call(method, handle, args: Uint8Array) -> [status, reply: Uint8Array] */
static JSValue native_call(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  uint32_t method, handle;
  size_t len;
  if (JS_ToUint32(ctx, &method, argv[0]) || JS_ToUint32(ctx, &handle, argv[1])) return JS_EXCEPTION;
  uint8_t *args = JS_GetUint8Array(ctx, &len, argv[2]);
  if (!args) return JS_EXCEPTION;
  /* (The kernel core's calls, by which methods are found, leave a mark for the call they are made for.) */
  uint32_t from_end = timed;
  if (handle != 0) timed = 0;
  const uint8_t *made = args;
  uint8_t *copy = NULL;
  int status;
  for (;;) {
    status = __ossys_call(method, handle, made, (unsigned)len);
    if (status != SIGNALLED) break;
    /* (A timeout to shorten is changed in a copy: the caller's bytes stay as they were. Only a timeout to shorten: a
       call without one is made again exactly as at the first freeze, and memory is as it was then.) */
    if (!copy && timeout(args, len, from_end) && (copy = malloc(len ? len : 1))) { memcpy(copy, args, len); made = copy; }
    __ossys_call_signalled(copy, len, from_end);
  }
  free(copy);
  unsigned size = __ossys_reply_size();
  uint8_t *reply = js_malloc(ctx, size ? size : 1);
  if (!reply) return JS_EXCEPTION;
  __ossys_reply_read(reply);
  JSValue bytes = JS_NewUint8ArrayCopy(ctx, reply, size);
  js_free(ctx, reply);
  if (JS_IsException(bytes)) return bytes;
  JSValue out = JS_NewArray(ctx);
  JS_SetPropertyUint32(ctx, out, 0, JS_NewInt32(ctx, status));
  JS_SetPropertyUint32(ctx, out, 1, bytes);
  return out;
}

static JSValue native_fd_handle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  int32_t fd;
  if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
  return JS_NewInt32(ctx, __ossys_fd_handle(fd));
}

/* Strings cross the wire as UTF-8; QuickJS has no TextEncoder of its own. */
static JSValue native_encode(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  size_t len;
  const char *text = JS_ToCStringLen(ctx, &len, argv[0]);
  if (!text) return JS_EXCEPTION;
  JSValue bytes = JS_NewUint8ArrayCopy(ctx, (const uint8_t *)text, len);
  JS_FreeCString(ctx, text);
  return bytes;
}

static JSValue native_decode(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  size_t len;
  uint8_t *bytes = JS_GetUint8Array(ctx, &len, argv[0]);
  if (!bytes) return JS_EXCEPTION;
  return JS_NewStringLen(ctx, (const char *)bytes, len);
}

/* Pixel surfaces (packages/c/include/ossys/surface.h says what each does). The
   personality copies a present out of the process's own memory: here, straight out of the
   Uint8Array the program drew in. The typed API is Surface in ossys/wimp. */
__attribute__((import_module("ossys"), import_name("surface_create")))
int __ossys_surface_create(int width, int height, int format);
__attribute__((import_module("ossys"), import_name("surface_present")))
int __ossys_surface_present(int token, const void *pixels, int stride, const int *rects, int n);
__attribute__((import_module("ossys"), import_name("surface_wait")))
int __ossys_surface_wait(int token, int present, int timeout_ms);
__attribute__((import_module("ossys"), import_name("surface_state")))
int __ossys_surface_state(int token);
__attribute__((import_module("ossys"), import_name("surface_frames")))
int __ossys_surface_frames(int token);
__attribute__((import_module("ossys"), import_name("surface_free")))
int __ossys_surface_free(int token);

/* Every surface call takes int32 arguments and gives an int32 (a negative errno on failure). */
static JSValue native_surface(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int which) {
  int32_t a[3] = { 0, 0, 0 };
  for (int i = 0; i < argc && i < 3; i++) if (JS_ToInt32(ctx, &a[i], argv[i])) return JS_EXCEPTION;
  switch (which) {
    case 0: return JS_NewInt32(ctx, __ossys_surface_create(a[0], a[1], a[2]));
    case 1: return JS_NewInt32(ctx, __ossys_surface_wait(a[0], a[1], a[2]));
    case 2: return JS_NewInt32(ctx, __ossys_surface_state(a[0]));
    case 3: return JS_NewInt32(ctx, __ossys_surface_frames(a[0]));
    default: return JS_NewInt32(ctx, __ossys_surface_free(a[0]));
  }
}

/* surfacePresent(token, pixels: Uint8Array, stride, rects: Int32Array of x, y, w, h fours) -> number, or -errno */
static JSValue native_surface_present(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  int32_t token, stride;
  size_t len, rlen;
  if (JS_ToInt32(ctx, &token, argv[0]) || JS_ToInt32(ctx, &stride, argv[2])) return JS_EXCEPTION;
  uint8_t *pixels = JS_GetUint8Array(ctx, &len, argv[1]);
  if (!pixels) return JS_EXCEPTION;
  size_t offset, bytes, per;
  JSValue buffer = JS_GetTypedArrayBuffer(ctx, argv[3], &offset, &bytes, &per);
  if (JS_IsException(buffer)) return buffer;
  uint8_t *base = JS_GetArrayBuffer(ctx, &rlen, buffer);
  JS_FreeValue(ctx, buffer);
  if (!base || per != 4 || bytes % 16 || bytes == 0 || bytes > 4096 * 16 || stride < 0) return JS_ThrowRangeError(ctx, "1 to 4096 rectangles as an Int32Array, and a stride of 0 or more");
  const int32_t *rects = (const int32_t *)(base + offset);
  int n = (int)(bytes / 16);
  for (int i = 0; i < n; i++) {
    /* The last byte the personality would read must be in the array (it clips to the surface first, which only makes less). */
    const int32_t *r = rects + i * 4;
    long long x = r[0] < 0 ? 0 : r[0], y = r[1] < 0 ? 0 : r[1];
    long long w = (long long)r[0] + r[2] - x, h = (long long)r[1] + r[3] - y;
    if (w > 0 && h > 0 && (y + h - 1) * stride + (x + w) * 4 > (long long)len) return JS_ThrowRangeError(ctx, "a rectangle reaches past the end of the pixels");
  }
  return JS_NewInt32(ctx, __ossys_surface_present(token, pixels, stride, rects, n));
}

static const JSCFunctionListEntry native_funcs[] = {
  JS_CFUNC_MAGIC_DEF("surfaceCreate", 3, native_surface, 0),
  JS_CFUNC_MAGIC_DEF("surfaceWait", 3, native_surface, 1),
  JS_CFUNC_MAGIC_DEF("surfaceState", 1, native_surface, 2),
  JS_CFUNC_MAGIC_DEF("surfaceFrames", 1, native_surface, 3),
  JS_CFUNC_MAGIC_DEF("surfaceFree", 1, native_surface, 4),
  JS_CFUNC_DEF("surfacePresent", 4, native_surface_present),
  JS_CFUNC_DEF("call", 3, native_call),
  JS_CFUNC_DEF("timed", 1, native_timed),
  JS_CFUNC_DEF("fdHandle", 1, native_fd_handle),
  JS_CFUNC_DEF("encode", 1, native_encode),
  JS_CFUNC_DEF("decode", 1, native_decode),
};

static int native_init(JSContext *ctx, JSModuleDef *m) {
  return JS_SetModuleExportList(ctx, m, native_funcs, sizeof(native_funcs) / sizeof(native_funcs[0]));
}

/* Called for every new context (a line the recipe adds to qjs.c). */
void ossys_qjs_init(JSContext *ctx) {
  JSModuleDef *m = JS_NewCModule(ctx, "ossys:native", native_init);
  if (m) JS_AddModuleExportList(ctx, m, native_funcs, sizeof(native_funcs) / sizeof(native_funcs[0]));
}

/* The library's modules, as qjsc wrote them (lib-*.c beside this file in the build). */
extern const uint8_t ossys_lib_ossys[], ossys_lib_abi[], ossys_lib_wimp[], ossys_lib_templates[], ossys_lib_toolbox[];
extern const uint32_t ossys_lib_ossys_size, ossys_lib_abi_size, ossys_lib_wimp_size, ossys_lib_templates_size, ossys_lib_toolbox_size;

/* The module loader (the recipe names it in qjs.c in place of js_module_loader): the library's
   modules from the program itself, anything else from a file as QuickJS does. */
JSModuleDef *ossys_module_loader(JSContext *ctx, const char *name, void *opaque, JSValueConst attributes) {
  const uint8_t *code = NULL;
  uint32_t size = 0;
  if (!strcmp(name, "ossys")) code = ossys_lib_ossys, size = ossys_lib_ossys_size;
  else if (!strcmp(name, "ossys/abi")) code = ossys_lib_abi, size = ossys_lib_abi_size;
  else if (!strcmp(name, "ossys/wimp")) code = ossys_lib_wimp, size = ossys_lib_wimp_size;
  else if (!strcmp(name, "ossys/templates")) code = ossys_lib_templates, size = ossys_lib_templates_size;
  else if (!strcmp(name, "ossys/toolbox")) code = ossys_lib_toolbox, size = ossys_lib_toolbox_size;
  if (!code) return js_module_loader(ctx, name, opaque, attributes);
  JSValue module = JS_ReadObject(ctx, code, size, JS_READ_OBJ_BYTECODE);
  if (JS_IsException(module)) return NULL;
  if (js_module_set_import_meta(ctx, module, false, false) < 0) { JS_FreeValue(ctx, module); return NULL; }
  JSModuleDef *m = JS_VALUE_GET_PTR(module);
  JS_FreeValue(ctx, module);
  return m;
}
