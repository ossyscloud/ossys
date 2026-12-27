#ifndef BLINK_SHM_H_
#define BLINK_SHM_H_
// Memory shared between Linux programs of one confinement tree (shm.c), part of OSSys's Blink port; ISC licence, as
// Blink.
#include <stdbool.h>
#include "blink/types.h"

struct Machine;
struct System;

// A page of a region of OSSys's shared buffer: PAGE_TA holds bit 47 (so that it names no memory of Blink's, and
// GetPageAddress gives 0), the slot (bits 36 to 46) and the page's index in the region (bits 12 to 35). PAGE_U is
// kept clear on it, so that every access by the guest fails the page's test and comes to ShmLookup; whether it may
// be read is PAGE_SHMR. PAGE_RW and PAGE_XD mean what they mean elsewhere.
#define PAGE_SHM  0x0001000000000000  // a page of a shared region
#define PAGE_SHMR 0x0002000000000000  // such a page readable
// A page of a shared region as this thread's run holds it (shm.c, "Runs"): an entry put only in the thread's TLB and
// its translator's page table, never in the page table, whose PAGE_TA is the address of the thread's copy of the page
// (GetPageAddress gives it). PAGE_U and PAGE_RW are as the copy may be used without coming to ShmLookup; PAGE_XD is
// always set, so that code is never fetched or translated from a copy.
#define PAGE_SHMC 0x0004000000000000
#define SHM_SLOT(e)  ((int)(((e) >> 36) & 2047))
#define SHM_INDEX(e) ((u32)(((e) >> 12) & 0xffffff))
#define SHM_TA(slot, index) \
  (0x0000800000000000ull | (u64)(slot) << 36 | (u64)(index) << 12)
#define kShmSlots 2048
// The instruction touched shared memory and nothing overlapped a page: what m->stashaddr is set to, so that
// CommitStash is called at the instruction's end.
#define kShmOnly ((i64)-1)

u8 *ShmLookup(struct Machine *, i64, u64, u64, u64);
bool ShmAllows(u64, u64, u64);
void ShmCommit(struct Machine *);
void ShmAbandon(struct Machine *);
void ShmEndRun(struct Machine *);
void ShmAttend(struct Machine *);
void ShmPause(struct Machine *);
void ShmExit(struct Machine *);
void ShmForked(void);
struct sigaction;
void ShmStopDefault(int, struct sigaction *);
void ShmUnref(u64);
u64 ShmProtect(u64, u64);
i64 ShmMmap(struct Machine *, i64, i64, u64, int, i64, bool);
int ShmSync(struct System *, i64, i64);
void ShmFinish(void);
bool ShmFutexEntry(struct Machine *, i64, int *, u32 *);
int ShmFutex(struct Machine *, int, u32, int, u32, i64, int, i64, u32, bool);
i64 SysShmget(struct Machine *, i32, u64, i32);
i64 SysShmat(struct Machine *, i32, i64, i32);
int SysShmdt(struct Machine *, i64);
int SysShmctl(struct Machine *, i32, i32, i64);
const char *ShmPath(const char *, char *, unsigned long);
void ShmUnlinking(const char *);
i64 ReserveVirtualShared(struct System *, i64, i64, u64, int, u32, bool);
#endif
