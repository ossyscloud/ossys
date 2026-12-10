/* ossys, threaded libc: one thread pointer per thread (see arch/wasm32/pthread_arch.h). */
#include <stdint.h>

_Thread_local uintptr_t __ossys_thread_pointer;

int __set_thread_area(void *p)
{
	__ossys_thread_pointer = (uintptr_t)p;
	return 0;
}
