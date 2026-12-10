/* ossys: the child of musl's posix_spawn (src/process/posix_spawn.c), in both C libraries.

   musl makes that child by clone(CLONE_VM|CLONE_VFORK): a child that borrows the parent's memory
   and a small stack of its own until it calls exec or _exit. A WebAssembly program cannot run a
   second stack in its own memory, but that child needs no memory in common with its parent: it
   reads the arguments it was given, changes only its own descriptors, signal dispositions and ids,
   and reports a failure through a close-on-exec pipe, which is also what keeps the parent waiting
   until it has exec'd. So it is run as a forked child (a copy of memory, on the stack it already
   has). It is here rather than in __clone so that only a program that spawns imports fork: one
   that only starts threads (__clone) is then not instrumented by Asyncify for it. */
#define _GNU_SOURCE
#include "pthread_impl.h"
#include "syscall.h"

__attribute__((import_module("ossys"), import_name("fork")))
long __ossys_fork(void);

int __ossys_spawn_fork(int (*fn)(void *), void *arg)
{
	/* The caller has blocked every signal already, as it must for a vfork child. */
	long pid = __ossys_fork();
	if (pid) return pid; /* the child's pid, or -errno */
	__pthread_self()->tid = __syscall(SYS_set_tid_address, &__thread_list_lock);
	__syscall(SYS_exit_group, fn(arg));
	for (;;);
}
