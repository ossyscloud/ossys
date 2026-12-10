/* ossys, the C library without threads: no clone is supported. (posix_spawn's child, the one
   clone musl itself asks for, is made by src/process/wasm32/__ossys_spawn_fork.c; threads are the
   threaded C library's, overlay-threads/src/thread/wasm32/clone.c.) */
#include <errno.h>
#include "pthread_impl.h"

int __clone(int (*fn)(void *), void *stack, int flags, void *arg, ...)
{
	(void)fn; (void)stack; (void)flags; (void)arg;
	return -ENOSYS;
}
