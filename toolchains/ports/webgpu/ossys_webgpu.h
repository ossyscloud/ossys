/* Between ossys_webgpu.c and what gen.py writes. */
void ossys_wgpu_add_ref(void *object);
void ossys_wgpu_release(void *object);
/* A function of webgpu.h that OSSys has not: said by name, and the program ends. */
_Noreturn void ossys_wgpu_missing(const char *name);
