/* ossys/shared.h: memory shared between processes, explicitly.
   Header only: the work is the POSIX personality's (packages/personalities/src/shared.ts) and the Sync module's.

       #include <ossys/shared.h>

       int r = ossys_shared_create(4096);           // a region of 4096 bytes, all zero: its handle, or -1 (errno)
       if (fork() == 0) {                           // a forked child inherits the handle
         ossys_shared_add32(r, 0, 1);               // atomically, as every process sees it
         ossys_shared_wake(r, 0, -1);
         _exit(0);
       }
       while (ossys_shared_load32(r, 0) == 0) ossys_shared_wait(r, 0, 0, -1);

   Processes share no memory (each is its own WebAssembly instance), so a region is not in the program's
   memory and has no address: it is reached by its handle and an offset, one import call per access and no
   call to the kernel. ossys_shared_read and _write copy bytes between it and the program's memory; the
   32-bit atomics take an offset that is a multiple of 4 within the region (anything else is a fault: the
   program ends, as for a bad pointer). Another process that did not inherit the handle opens the region by
   its token (ossys_shared_token: 32 hexadecimal digits) while some process holds it. A region goes when its
   last handle is closed; exec closes this process's. mmap(MAP_SHARED|MAP_ANONYMOUS), shm_open and shmget
   still fail: they promise ordinary memory, which this is not. */
#ifndef OSSYS_SHARED_H
#define OSSYS_SHARED_H
#include <errno.h>
#include <stdint.h>
#include <unistd.h>

__attribute__((import_module("ossys"), import_name("shared_read")))
int __ossys_shared_read(int handle, uint32_t offset, void *to, uint32_t length);
__attribute__((import_module("ossys"), import_name("shared_write")))
int __ossys_shared_write(int handle, uint32_t offset, const void *from, uint32_t length);
__attribute__((import_module("ossys"), import_name("shared_load32")))
int32_t ossys_shared_load32(int handle, uint32_t offset);
__attribute__((import_module("ossys"), import_name("shared_store32")))
int32_t ossys_shared_store32(int handle, uint32_t offset, int32_t value);
/** Adds `value`; returns the word before. */
__attribute__((import_module("ossys"), import_name("shared_add32")))
int32_t ossys_shared_add32(int handle, uint32_t offset, int32_t value);
/** Puts `value` if the word holds `expected`; returns the word before. */
__attribute__((import_module("ossys"), import_name("shared_cas32")))
int32_t ossys_shared_cas32(int handle, uint32_t offset, int32_t expected, int32_t value);

/* OSSys's own system call for regions, and its operations. */
#define OSSYS_SYS_SHARED 1103
enum { OSSYS_SHARED_CREATE, OSSYS_SHARED_OPEN, OSSYS_SHARED_CLOSE, OSSYS_SHARED_TOKEN, OSSYS_SHARED_SIZE, OSSYS_SHARED_WAIT, OSSYS_SHARED_WAKE, OSSYS_SHARED_KEYED };

/** A new region of `size` bytes, all zero: its handle, or -1 (errno ENOMEM when the shared buffer is full, ENOSYS where there is none). */
static inline int ossys_shared_create(uint32_t size) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CREATE, size); }
/** The region with this token (ENOENT: none, or no longer). */
static inline int ossys_shared_open(const char *token) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_OPEN, token); }
/** The region with this name, made with `size` bytes, all zero, if there is none yet; it goes with its last handle. A name is seen only
    within a confined program's own tree, or by everything unconfined: the way for a confined program's processes to meet, which may
    not open by token. */
static inline int ossys_shared_keyed(const char *name, uint32_t size) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_KEYED, name, size, 0); }
static inline int ossys_shared_close(int handle) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CLOSE, handle); }
/** Writes the region's token and a NUL into `out` (33 bytes). */
static inline int ossys_shared_token(int handle, char out[33]) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_TOKEN, handle, out); }
/** The region's size in bytes, or -1. */
static inline int ossys_shared_size(int handle) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_SIZE, handle); }
/** Copies `length` bytes at `offset` of the region into `to`: 0, or -1 (EINVAL: not all inside it; EBADF: not a region held). */
static inline int ossys_shared_read(int handle, uint32_t offset, void *to, uint32_t length) {
  int r = __ossys_shared_read(handle, offset, to, length);
  return r < 0 ? (errno = -r, -1) : 0;
}
static inline int ossys_shared_write(int handle, uint32_t offset, const void *from, uint32_t length) {
  int r = __ossys_shared_write(handle, offset, from, length);
  return r < 0 ? (errno = -r, -1) : 0;
}
/** Waits while the word at `offset` holds `expected` (a futex wait): 0 when woken, -1 with EAGAIN (it did not hold it), ETIMEDOUT or EINTR. */
static inline int ossys_shared_wait(int handle, uint32_t offset, int32_t expected, int timeout_ms) {
  return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_WAIT, handle, offset, expected, timeout_ms);
}
/** Wakes up to `count` waiters on the word at `offset` (negative: all): how many were woken. */
static inline int ossys_shared_wake(int handle, uint32_t offset, int count) { return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_WAKE, handle, offset, count); }
#endif
