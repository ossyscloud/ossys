#ifndef BLINK_PTRACE_H_
#define BLINK_PTRACE_H_
// ptrace between Linux programs (ptrace.c), part of OSSys's Blink port; ISC licence, as Blink (ADR 0140).
#include <stdbool.h>
#include <sys/resource.h>
#include "blink/types.h"

struct Machine;

// Whether this process is traced: the one test an untraced program's system call makes, at its entry and at its exit.
extern bool g_ptraced;

// What a stop inside a system call reports as the call's result before it: the call goes on afterwards (it is entered
// again, as Linux restarts it), or it is over (kPtraceDone: its own result, 0).
#define kPtraceRestart ((i64)-512)
#define kPtraceDone    ((i64)0)

void PtraceInit(void);
i64 SysPtrace(struct Machine *, i64, i64, i64, i64);
i64 SysProcessVmReadv(struct Machine *, i32, i64, u64, i64, u64, u64);
int PtraceWait(struct Machine *, int, int *, int, struct rusage *, bool *);
void PtraceSyscallEntry(struct Machine *);
void PtraceSyscallExit(struct Machine *);
int PtraceSignal(struct Machine *, int, int, i64);
void PtraceFork(struct Machine *, int, u64);
void PtraceForked(struct Machine *, u64);
void PtraceExec(struct Machine *);
void PtraceExit(struct Machine *, int);
void PtraceLeaving(bool);
// Stage 2, what a debugger asks.
bool PtraceStep(struct Machine *);
void PtraceAuxv(i64);
void PtraceDefault(int);
int PtraceOpen(struct Machine *, const char *);
#endif
