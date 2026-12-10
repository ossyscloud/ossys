/* ossys: system calls leave the program through one import. The POSIX personality in the
   process worker implements it, using Linux's generic (asm-generic) syscall numbers.
   `long` is 32 bits, so a 64-bit argument travels as two, low half first.

   Signal handlers are run here, by the program, after the call has returned (see
   src/signal/wasm32/__ossys_signalled.c): when one is due the personality answers
   __OSSYS_SIGNALLED, and the program asks it for the handler and calls it, so nothing but the
   program's own frames lies under a handler, and a handler may fork. */
#define __SYSCALL_LL_E(x) \
((union { long long ll; long l[2]; }){ .ll = x }).l[0], \
((union { long long ll; long l[2]; }){ .ll = x }).l[1]
#define __SYSCALL_LL_O(x) __SYSCALL_LL_E((x))

__attribute__((import_module("ossys"), import_name("syscall")))
long __ossys_syscall_import(long n, long a, long b, long c, long d, long e, long f);

#define __OSSYS_SIGNALLED (-4096L)
long __ossys_signalled(long r);

static inline long __ossys_syscall(long n, long a, long b, long c, long d, long e, long f)
{
	long r = __ossys_syscall_import(n, a, b, c, d, e, f);
	if (__builtin_expect(r == __OSSYS_SIGNALLED, 0)) r = __ossys_signalled(r);
	return r;
}

static inline long __syscall0(long n) { return __ossys_syscall(n, 0, 0, 0, 0, 0, 0); }
static inline long __syscall1(long n, long a) { return __ossys_syscall(n, a, 0, 0, 0, 0, 0); }
static inline long __syscall2(long n, long a, long b) { return __ossys_syscall(n, a, b, 0, 0, 0, 0); }
static inline long __syscall3(long n, long a, long b, long c) { return __ossys_syscall(n, a, b, c, 0, 0, 0); }
static inline long __syscall4(long n, long a, long b, long c, long d) { return __ossys_syscall(n, a, b, c, d, 0, 0); }
static inline long __syscall5(long n, long a, long b, long c, long d, long e) { return __ossys_syscall(n, a, b, c, d, e, 0); }
static inline long __syscall6(long n, long a, long b, long c, long d, long e, long f) { return __ossys_syscall(n, a, b, c, d, e, f); }

#define IPC_64 0
