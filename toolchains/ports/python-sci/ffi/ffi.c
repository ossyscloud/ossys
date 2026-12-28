// OSSys's libffi (see ffi.h): type descriptions, call interfaces, and calls made by the personality.
#include "ffi.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define SCALAR(name, t, code) ffi_type ffi_type_##name = { sizeof(t), _Alignof(t), code, NULL }
ffi_type ffi_type_void = { 1, 1, FFI_TYPE_VOID, NULL };
SCALAR(uint8, uint8_t, FFI_TYPE_UINT8);
SCALAR(sint8, int8_t, FFI_TYPE_SINT8);
SCALAR(uint16, uint16_t, FFI_TYPE_UINT16);
SCALAR(sint16, int16_t, FFI_TYPE_SINT16);
SCALAR(uint32, uint32_t, FFI_TYPE_UINT32);
SCALAR(sint32, int32_t, FFI_TYPE_SINT32);
SCALAR(uint64, uint64_t, FFI_TYPE_UINT64);
SCALAR(sint64, int64_t, FFI_TYPE_SINT64);
SCALAR(float, float, FFI_TYPE_FLOAT);
SCALAR(double, double, FFI_TYPE_DOUBLE);
SCALAR(longdouble, long double, FFI_TYPE_LONGDOUBLE);
SCALAR(pointer, void *, FFI_TYPE_POINTER);
static ffi_type *complex_float[] = { &ffi_type_float, NULL };
static ffi_type *complex_double[] = { &ffi_type_double, NULL };
static ffi_type *complex_longdouble[] = { &ffi_type_longdouble, NULL };
ffi_type ffi_type_complex_float = { 2 * sizeof(float), _Alignof(float), FFI_TYPE_COMPLEX, complex_float };
ffi_type ffi_type_complex_double = { 2 * sizeof(double), _Alignof(double), FFI_TYPE_COMPLEX, complex_double };
ffi_type ffi_type_complex_longdouble = { 2 * sizeof(long double), _Alignof(long double), FFI_TYPE_COMPLEX, complex_longdouble };

/* A structure's size and alignment, worked out from its elements the first time it is used. */
static ffi_status layout(ffi_type *t) {
  if (t->type != FFI_TYPE_STRUCT || t->size) return t && t->type <= FFI_TYPE_LAST ? FFI_OK : FFI_BAD_TYPEDEF;
  if (!t->elements) return FFI_BAD_TYPEDEF;
  size_t size = 0, align = 1;
  for (ffi_type **e = t->elements; *e; e++) {
    if (layout(*e) != FFI_OK) return FFI_BAD_TYPEDEF;
    size = (size + (*e)->alignment - 1) / (*e)->alignment * (*e)->alignment;
    size += (*e)->size;
    if ((*e)->alignment > align) align = (*e)->alignment;
  }
  t->size = (size + align - 1) / align * align;
  t->alignment = (unsigned short)align;
  return t->size ? FFI_OK : FFI_BAD_TYPEDEF;
}

ffi_status ffi_get_struct_offsets(ffi_abi abi, ffi_type *t, size_t *offsets) {
  if (abi != FFI_WASM32 || !t || t->type != FFI_TYPE_STRUCT || layout(t) != FFI_OK) return FFI_BAD_TYPEDEF;
  size_t at = 0;
  for (ffi_type **e = t->elements; *e; e++) {
    at = (at + (*e)->alignment - 1) / (*e)->alignment * (*e)->alignment;
    if (offsets) *offsets++ = at;
    at += (*e)->size;
  }
  return FFI_OK;
}

ffi_status ffi_prep_cif_var(ffi_cif *cif, ffi_abi abi, unsigned nfixed, unsigned ntotal, ffi_type *rtype, ffi_type **atypes) {
  if (abi != FFI_WASM32) return FFI_BAD_ABI;
  if (layout(rtype) != FFI_OK) return FFI_BAD_TYPEDEF;
  unsigned bytes = 0;
  for (unsigned i = 0; i < ntotal; i++) {
    if (layout(atypes[i]) != FFI_OK || atypes[i]->type == FFI_TYPE_VOID) return FFI_BAD_ARGTYPE;
    bytes = (bytes + atypes[i]->alignment - 1) / atypes[i]->alignment * atypes[i]->alignment + atypes[i]->size;
  }
  *cif = (ffi_cif){ abi, ntotal, atypes, rtype, bytes, nfixed };
  return FFI_OK;
}

ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned nargs, ffi_type *rtype, ffi_type **atypes) {
  return ffi_prep_cif_var(cif, abi, nargs, nargs, rtype, atypes);
}

// The personality makes the call: the function at table index `fn`, the cif's fixed arguments from
// `avalue`, then (if variadic) a pointer to `varargs`; the result to `rvalue`.
__attribute__((import_module("ossys"), import_name("ffi_call")))
void __ossys_ffi_call(void (*fn)(void), ffi_cif *cif, void *rvalue, void **avalue, void *varargs);

void ffi_call(ffi_cif *cif, void (*fn)(void), void *rvalue, void **avalue) {
  if (cif->nfixed == cif->nargs) { __ossys_ffi_call(fn, cif, rvalue, avalue, NULL); return; }
  // (The variable arguments, as the C ABI passes them: each in turn at its own alignment, in a buffer.)
  unsigned char buf[cif->bytes + 16] __attribute__((aligned(16)));
  size_t at = 0;
  for (unsigned i = cif->nfixed; i < cif->nargs; i++) {
    ffi_type *t = cif->arg_types[i];
    // (A structure is passed by its address; a float is promoted to double.)
    if (t->type == FFI_TYPE_STRUCT || t->type == FFI_TYPE_COMPLEX) {
      at = (at + 3) & ~(size_t)3; memcpy(buf + at, &avalue[i], 4); at += 4;
    } else if (t->type == FFI_TYPE_FLOAT) {
      double d = *(float *)avalue[i]; at = (at + 7) & ~(size_t)7; memcpy(buf + at, &d, 8); at += 8;
    } else if (t->size < 4) {
      int32_t v = t->type == FFI_TYPE_SINT8 ? *(int8_t *)avalue[i] : t->type == FFI_TYPE_UINT8 ? *(uint8_t *)avalue[i]
        : t->type == FFI_TYPE_SINT16 ? *(int16_t *)avalue[i] : *(uint16_t *)avalue[i];
      at = (at + 3) & ~(size_t)3; memcpy(buf + at, &v, 4); at += 4;
    } else {
      at = (at + t->alignment - 1) / t->alignment * t->alignment; memcpy(buf + at, avalue[i], t->size); at += t->size;
    }
  }
  __ossys_ffi_call(fn, cif, rvalue, avalue, buf);
}

// Closures: C calling a Python function through a pointer. The pointer (`code`) is a slot of the
// function table, kept at ffi_closure_alloc; ffi_prep_closure_loc has the personality put there a
// function of the call interface's signature, which hands its arguments to closure->fun.
__attribute__((import_module("ossys"), import_name("ffi_slot"))) int __ossys_ffi_slot(void);
__attribute__((import_module("ossys"), import_name("ffi_closure"))) int __ossys_ffi_closure(int slot, ffi_closure *closure);

void *ffi_closure_alloc(size_t size, void **code) {
  ffi_closure *c = calloc(1, size < sizeof(ffi_closure) ? sizeof(ffi_closure) : size);
  if (!c) return NULL;
  int slot = __ossys_ffi_slot();
  if (slot <= 0) { free(c); return NULL; }
  c->code = (void *)(uintptr_t)slot;
  if (code) *code = c->code;
  return c;
}
__attribute__((import_module("ossys"), import_name("ffi_free"))) void __ossys_ffi_free(int slot);
void ffi_closure_free(void *closure) {
  // (The slot is free for another closure, and nothing can be called through it meanwhile.)
  if (closure) __ossys_ffi_free((int)(uintptr_t)((ffi_closure *)closure)->code);
  free(closure);
}
ffi_status ffi_prep_closure_loc(ffi_closure *closure, ffi_cif *cif, void (*fun)(ffi_cif *, void *, void **, void *), void *user_data, void *code) {
  if (!closure || code != closure->code || cif->nfixed != cif->nargs) return FFI_BAD_ABI;
  closure->cif = cif;
  closure->fun = fun;
  closure->user_data = user_data;
  return __ossys_ffi_closure((int)(uintptr_t)code, closure) == 0 ? FFI_OK : FFI_BAD_TYPEDEF;
}
ffi_status ffi_prep_closure(ffi_closure *closure, ffi_cif *cif, void (*fun)(ffi_cif *, void *, void **, void *), void *user_data) {
  return ffi_prep_closure_loc(closure, cif, fun, user_data, closure->code);
}
