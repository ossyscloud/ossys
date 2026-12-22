/* ossys, threaded libc: one thread pointer per thread (see arch/wasm32/pthread_arch.h).

   The first call is the main thread's, from __init_tls, which has just sized musl's own
   thread-local area (libc.tls_size: struct pthread and its dtv; a WebAssembly program has no
   PT_TLS). The linker's thread-local block (__tls_size bytes, __tls_align) is added to that size
   here, once, so that pthread_create counts it in each new thread's mapping and clone.c puts it
   in that area, just below the thread's struct pthread, rather than carving it from the stack
   (a thread then got that much less stack than it asked for, and a block of a few hundred KB ran
   its stack below the mapping). Every later call (a new thread's, a fork's child has the counted
   size already) leaves it. */
#include <stdint.h>
#include "libc.h"

_Thread_local uintptr_t __ossys_thread_pointer;

static int counted;

int __set_thread_area(void *p)
{
	if (!counted) {
		size_t align = __builtin_wasm_tls_align();
		if (align < 16) align = 16;
		libc.tls_size += __builtin_wasm_tls_size() + align + 15 & -16;
		counted = 1;
	}
	__ossys_thread_pointer = (uintptr_t)p;
	return 0;
}
