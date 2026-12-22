/* ossys, threaded libc: clone for threads, and for posix_spawn.

   A thread (CLONE_VM|CLONE_THREAD|CLONE_SETTLS, as musl's pthread_create asks) is another worker
   running this program on the same memory. WebAssembly cannot enter a function on another stack,
   so the arguments go to the personality (ossys.thread_spawn), which has the kernel start the
   worker; that worker sets its stack pointer to `sp` and enters __ossys_thread_entry below. The
   thread's thread-local storage (the linker's: __tls_base and the .tdata image) is a block just
   below its struct pthread (`tls`, the thread pointer), in musl's thread-local area, which
   __set_thread_area.c made large enough for it: so it is inside the thread's mapping, apart from
   its stack, and goes when the mapping is unmapped. The stack is all that musl gave.

   CLONE_PARENT_SETTID, CLONE_CHILD_CLEARTID: the personality writes the new thread's id to *ptid
   and, when the thread ends, clears *ctid and wakes whoever waits on it (pthread_join, and the
   thread list lock musl holds over a thread's exit).

   No other clone is supported: posix_spawn's child (CLONE_VM|CLONE_VFORK) is made by
   overlay/src/process/wasm32/__ossys_spawn_fork.c, so that a program that only starts threads
   does not import fork (and is not instrumented by Asyncify for it). */
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <stdarg.h>
#include <stdint.h>
#include "pthread_impl.h"
#include "syscall.h"

/* What the personality reads, at once (it lives on the caller's stack). */
struct __ossys_thread_start {
	int (*fn)(void *);
	void *arg;
	void *tp;
	void *tls;
	uintptr_t sp;
	int flags;
	int *ptid;
	int *ctid;
};

__attribute__((import_module("ossys"), import_name("thread_spawn")))
long __ossys_thread_spawn(struct __ossys_thread_start *start);

void __wasm_init_tls(void *);

/* Where a new thread begins, its stack pointer already set by the personality. */
__attribute__((export_name("__ossys_thread_entry")))
void __ossys_thread_entry(int (*fn)(void *), void *arg, void *tp, void *tls)
{
	__wasm_init_tls(tls);
	__set_thread_area(tp);
	__syscall(SYS_exit, fn(arg));
	for (;;);
}

int __clone(int (*fn)(void *), void *stack, int flags, void *arg, ...)
{
	if ((flags & (CLONE_VM | CLONE_THREAD | CLONE_SETTLS)) != (CLONE_VM | CLONE_THREAD | CLONE_SETTLS)) return -ENOSYS;
	va_list ap;
	va_start(ap, arg);
	int *ptid = va_arg(ap, int *);
	void *tls = va_arg(ap, void *);
	int *ctid = va_arg(ap, int *);
	va_end(ap);
	size_t size = __builtin_wasm_tls_size(), align = __builtin_wasm_tls_align();
	if (align < 16) align = 16;
	uintptr_t block = ((uintptr_t)tls - size) & -(uintptr_t)align;
	struct __ossys_thread_start start = {
		fn, arg, tls, (void *)block, (uintptr_t)stack & -16, flags,
		flags & CLONE_PARENT_SETTID ? ptid : 0, flags & CLONE_CHILD_CLEARTID ? ctid : 0,
	};
	return __ossys_thread_spawn(&start);
}
