/* ossys/ptrace.h: ptrace for OSSys's own programs. Header only: the work is the POSIX personality's
   (packages/personalities/src/ptrace.ts), whose requests are answered only for a program that includes this.

       #include <ossys/ptrace.h>

       pid_t child = fork();
       if (child == 0) { ptrace(PTRACE_TRACEME, 0, 0, 0); execvp(argv[1], argv + 1); _exit(127); }
       waitpid(child, &status, 0);                    // exec's stop: SIGTRAP
       ptrace(PTRACE_SYSCALL, child, 0, 0);           // ... and on, a system call's entry and exit at a time

   Including it makes `ptrace` leave the program by an import of its own (ossys.ptrace) instead of by the system
   call's number: a program's imports are what tell its worker to load the part before the program runs, and a
   program without the import is refused (EPERM), as every program was before. So a tracer written for Linux needs
   only this header in place of, or after, <sys/ptrace.h> (`-include ossys/ptrace.h` will do). The child a tracer
   forks runs the same program, so it has the part too, and PTRACE_TRACEME is for such a child alone.

   What there is (docs/ref/posix.md, "ptrace"): PTRACE_TRACEME, CONT, SYSCALL, DETACH, KILL, SETOPTIONS (TRACESYSGOOD,
   TRACEEXEC, TRACEEXIT, EXITKILL; TRACEFORK and TRACEVFORK report the event and the child runs untraced),
   GETEVENTMSG, GETSIGINFO, PEEKTEXT/PEEKDATA and POKETEXT/POKEDATA (a program's memory: its code has no address),
   GET_SYSCALL_INFO, GETREGSET and SETREGSET of NT_PRSTATUS over the register set below, process_vm_readv and
   process_vm_writev of a stopped tracee; and OSSys's own, below. PTRACE_ATTACH and PTRACE_SEIZE of a program that
   runs (with PTRACE_INTERRUPT, of one seized), for a tracer whose program has been granted ossys:kernel/attach
   (`*grant /bin/mydebugger ossys:kernel/attach`, and the tracer started by that whole path): EPERM without the grant,
   of a program that said prctl(PR_SET_DUMPABLE, 0), is traced already, holds a grant itself or is not one of OSSys's
   own POSIX programs. A program attached to has system-call and signal stops, its memory and its
   call stack, and stop points only if it was started with OSSYS_DEBUGGABLE=1 (they are put in as a program is loaded).
   PTRACE_LISTEN is EPERM; anything else is EIO. A program with threads is one tracee: at any stop but a system call's
   every thread of it is stopped, and PTRACE_CONT, PTRACE_SYSCALL and PTRACE_OSSYS_STEP let them all go on. It cannot
   itself trace. */
#ifndef OSSYS_PTRACE_H
#define OSSYS_PTRACE_H
#include <errno.h>
#include <stdarg.h>
#include <sys/ptrace.h>
#include <sys/types.h>

/* A WebAssembly program has no registers. What PTRACE_GETREGSET gives for NT_PRSTATUS is this set of OSSys's own:
   the system call the tracee is in, and where it is. PTRACE_SETREGSET takes the arguments at a call's entry and the
   result at its exit, and nothing else. */
struct user_regs_struct {
  unsigned long nr;      /* the system call's number at a system call's stop, otherwise -1 */
  unsigned long args[6]; /* its arguments */
  long ret;              /* its result at its exit (-ENOSYS at its entry) */
  unsigned long pc;      /* the innermost frame's place: an offset in the program's code section, as DWARF counts (0: not known) */
  unsigned long sp;      /* the stack pointer in memory (the global __stack_pointer) */
  unsigned long tid;     /* the thread this is of (the process's own number, for its first) */
};

/* (As <elf.h> has it.) */
#ifndef NT_PRSTATUS
#define NT_PRSTATUS 1
#endif

/* PTRACE_GET_SYSCALL_INFO's arch. */
#define AUDIT_ARCH_OSSYS_WASM32 0x40004f57

/* An option of OSSys's own (PTRACE_SETOPTIONS, PTRACE_OSSYS_SPAWN, and PTRACE_TRACEME's data): the next program the
   tracee execs is loaded with stop points, a check before each statement its line table names (a program built with
   `ossys-cc -ossys-debug`, or by `clang -g` in OSSys). Without it a traced program is the program as it is. */
#define PTRACE_O_OSSYS_STOPS 0x01000000

/* Another (30 Dec 2026): in a program with threads each writes down its call stack as it makes a system call, so that
   one that waits in it can be shown (NT_OSSYS_FRAMES of PTRACE_OSSYS_THREAD's). PTRACE_O_OSSYS_STOPS has it do so too.
   At the stop an attach makes, every thread's stack is there without it. */
#define PTRACE_O_OSSYS_STACKS 0x02000000

/* Goes on (data: a signal, as PTRACE_CONT) to the next statement: addr says which. PTRACE_SINGLESTEP is
   PTRACE_OSSYS_STEP_INTO. Only for a program loaded with stop points (EIO otherwise). The stop is SIGTRAP's, its
   si_code TRAP_TRACE; a breakpoint's is TRAP_BRKPT. */
#define PTRACE_OSSYS_STEP 0x4f01
#define PTRACE_OSSYS_STEP_INTO 0 /* the next statement anywhere */
#define PTRACE_OSSYS_STEP_OVER 1 /* the next in this call, or in one that called it */
#define PTRACE_OSSYS_STEP_OUT  2 /* the next in a call that called this one */

/* ptrace(PTRACE_OSSYS_SPAWN, 0, 0, options): the next program this process starts by posix_spawn is its tracee from
   the start, with these options, as if it had said PTRACE_TRACEME before its exec: its first stop is exec's. For a
   tracer that cannot fork (a program linked in OSSys). */
#define PTRACE_OSSYS_SPAWN 0x4f02

/* ptrace(PTRACE_OSSYS_THREAD, pid, tid, 0): in a program with threads, the thread whose registers and call stack are
   read, and which PTRACE_OSSYS_STEP steps (the others go on). At each stop it is the thread that stopped. */
#define PTRACE_OSSYS_THREAD 0x4f03

/* Register sets of OSSys's own, read by PTRACE_GETREGSET. */
#define NT_OSSYS_STOPS  0x4f530001 /* struct ptrace_ossys_stops */
#define NT_OSSYS_FRAMES 0x4f530002 /* the call stack, innermost first: a struct ptrace_ossys_frame each */
#define NT_OSSYS_PLACES 0x4f530003 /* every stop point's place, by number: an unsigned each */
#define NT_OSSYS_LOCALS 0x4f530004 /* ints: which global is the stack pointer, then for each frame of the call stack the
                                      local that holds its base (-1: none), as DWARF's DW_OP_WASM_location names them */

#define NT_OSSYS_THREADS 0x4f530005 /* a struct ptrace_ossys_thread for each thread, the one that stopped first */

struct ptrace_ossys_thread {
  int tid;
  int running;    /* 1: it had not come to a stop (it calls nothing, and has no checks in its loops): nothing is known of where it is */
};

struct ptrace_ossys_stops {
  unsigned table; /* where the stop points' bytes are in the tracee's memory: 1 written to one is a breakpoint, 0 none */
  unsigned count; /* how many stop points (0: the program has none) */
  int stop;       /* the stop point it is stopped at, or -1 */
  unsigned cut;   /* 1 if the engine showed only the innermost frames of the call stack */
};

struct ptrace_ossys_frame {
  unsigned pc;   /* an offset in the program's code section */
  unsigned base; /* the frame's base in memory (0: not known) */
};

__attribute__((import_module("ossys"), import_name("ptrace")))
long __ossys_ptrace(long request, long pid, void *addr, void *data);

/* ptrace, as the C library's is, by the import. */
static inline long ossys_ptrace(int request, ...) {
  va_list ap;
  long pid, r, word;
  void *addr, *data;
  va_start(ap, request);
  pid = va_arg(ap, pid_t);
  addr = va_arg(ap, void *);
  data = va_arg(ap, void *);
  va_end(ap);
  /* (PEEKTEXT, PEEKDATA and PEEKUSER answer by their value.) */
  if (request - 1U < 3) data = &word;
  r = __ossys_ptrace(request, pid, addr, data);
  if (r < 0 && r > -4096L) { errno = (int)-r; return -1; }
  if (request - 1U < 3) { errno = 0; return word; }
  return r;
}
#define ptrace ossys_ptrace

#endif
