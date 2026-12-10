/* ossys, threaded libc: a detached thread's last act, freeing its own stack and ending. musl's
   arches do this in assembly so as not to touch the stack after it is gone; here nothing in
   between uses the stack in memory (the two calls take constants and the function keeps no
   frame), and the personality ends the thread without returning to the program. */
#include <stddef.h>
#include "syscall.h"

_Noreturn void __unmapself(void *base, size_t size)
{
	__syscall(SYS_munmap, base, size);
	for (;;) __syscall(SYS_exit, 0);
}
