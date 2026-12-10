/* ossys, threaded libc: a cancellation point. musl's arches test the cancel flag in assembly
   between two labels, and the cancel signal's handler moves the program counter to __cp_cancel
   if it lands between them. WebAssembly has no program counter to move, so the flag is tested
   here before the call, and a call the cancel signal interrupts returns EINTR, which
   __syscall_cp_c turns into the cancel (see pthread_cancel.c, whose handler lets it). */
#include "pthread_impl.h"
#include "syscall.h"

const char __cp_begin[1], __cp_end[1], __cp_cancel[1];

hidden long __cancel(void);

long __syscall_cp_asm(volatile int *cancel, syscall_arg_t nr,
                      syscall_arg_t u, syscall_arg_t v, syscall_arg_t w,
                      syscall_arg_t x, syscall_arg_t y, syscall_arg_t z)
{
	if (*cancel) return __cancel();
	return __syscall(nr, u, v, w, x, y, z);
}
