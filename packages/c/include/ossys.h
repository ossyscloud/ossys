/* ossys.h: OSSys interface calls for C programs.

       #include <ossys/abi.h>

       ossys_handle env;
       const char *home;
       if (ossys_lookup(OSSYS_SYSTEM_ENV, &env) == 0 && ossys_system_env_get(env, "HOME", &home) == 0) ...

   ossys/abi.h is generated from the WIT files: a function to every method (its head says how
   they are shaped). This file is the runtime under them, in ossys.c: the wire format, which
   mirrors packages/abi/src/codec.ts byte for byte, and the memory that replies are kept in.

   Memory. What a call gives back (strings, lists, records with either inside) is kept by the
   runtime until ossys_release() is called, which lets go of all of it at once. A program with
   a loop calls it once each time round (ossys_wimp_poll does, for a desktop program); one
   that makes a few calls and ends need not call it at all. What is passed IN stays the
   caller's. Handles are numbers: ossys_drop() lets go of one.

   Compile a program with -I packages/c/include and with packages/c/ossys.c beside it
   (scripts/build-programs.sh does both for an application's !Run.c). */
#ifndef OSSYS_H
#define OSSYS_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

/* A handle on an interface, or on an object a module made (a window, a file). */
typedef uint32_t ossys_handle;
/* Bytes: a list<u8>. */
typedef struct { const uint8_t *data; uint32_t len; } ossys_bytes;

/* Finds the newest loaded implementation of an interface ("ossys:fs/fileswitch@0.3"; abi.h has
   a name for each, OSSYS_FS_FILESWITCH). 0, or -1 if nothing provides it or it is not allowed. */
int ossys_lookup(const char *name, ossys_handle *out);
/* Lets go of a handle: what it stands for is closed if this was the last. */
void ossys_drop(ossys_handle handle);
/* The handle behind an open file descriptor (the file keeps it: do not drop it), or -1. */
int ossys_fd_handle(int fd);
/* Why the last call that returned -1 did so. */
const char *ossys_error(void);
/* Lets go of everything calls have returned so far. */
void ossys_release(void);
/* Memory that lasts until the next ossys_release(), zeroed; never NULL (the program ends if there is none). */
void *ossys_alloc(size_t size);

/* Starts a program by its path, without a fork (the kernel reads it and follows a "#!" line).
   argv ends with NULL; argv[0] is a path, or a name in /bin. Its input and output are
   /dev/null, its environment the system variables; with new_session it leads a session and
   process group of its own. *child (if wanted) is a handle on it for the functions
   ossys_kernel_child_*; otherwise it is let go. 0, or -1 (ossys_error() says why: "not-found"). */
int ossys_start(const char *const argv[], const char *cwd, bool new_session, ossys_handle *child);

/* Several calls made together, in one call of the kernel's (core.all), which answers when every
   one of them has: for asking many things at once (a thousand files' details, a dozen files read)
   without a wait for each. They are written twice, with the same functions:

       ossys_together_begin();
       for (i = 0; i < n; i++) ossys_fs_descriptor_stat_at(root, path[i], NULL, NULL);  // noted, not made: -1
       ossys_together_send();                                                           // all of them, now
       for (i = 0; i < n; i++) r[i] = ossys_fs_descriptor_stat_at(root, path[i], &st[i], NULL);  // each one's answer, in order
       ossys_together_end();

   The second time round a function makes no call: it reads the next answer, whatever its
   arguments. Everything together must fit one message (1 MiB, and the answers another); do not
   call ossys_release() between the send and the last answer. ossys_lookup and ossys_drop are
   never noted: they are made where they stand. */
void ossys_together_begin(void);
/* 0, or -1 if the calls could not be made (then there are no answers). */
int ossys_together_send(void);
void ossys_together_end(void);
/* In place of ossys_together_send: the noted calls are waits (a descriptor's wait-readable, the
   Wimp's poll), and this returns with the first of them to answer, giving its place among them:
   make that one call again to read its answer. -1 if the time ran out first (timeout_ms; negative:
   no limit) or a signal arrived. The other waits are abandoned (core.first). */
int ossys_first_send(int32_t timeout_ms);

/* The next call's timeout (an s32 of milliseconds) is `from_end` bytes from the end of its arguments: if a freeze
   cuts its wait short, it is made again after for what is left of that time. Any other call made
   again after a freeze is made as it was. */
void ossys_timed(uint32_t from_end);

/* ---- For abi.h: one message out, one reply in ------------------------------------------- */
uint32_t ossys_bind(const char *interface, const char *method);
void ossys_w_reset(void);
void ossys_w_u8(uint8_t v);
void ossys_w_u16(uint16_t v);
void ossys_w_u32(uint32_t v);
void ossys_w_u64(uint64_t v);
void ossys_w_f32(float v);
void ossys_w_f64(double v);
void ossys_w_bytes(const void *data, uint32_t len);
void ossys_w_string(const char *text);
#define ossys_w_bool(v) ossys_w_u8((v) ? 1 : 0)
#define ossys_w_s8(v) ossys_w_u8((uint8_t)(v))
#define ossys_w_s16(v) ossys_w_u16((uint16_t)(v))
#define ossys_w_s32(v) ossys_w_u32((uint32_t)(v))
#define ossys_w_s64(v) ossys_w_u64((uint64_t)(v))
#define ossys_w_char(v) ossys_w_u32(v)
/* Sends what was written as a call of `method` on `handle`, and takes the reply to be read. 0 if the call was made. */
int ossys_call(uint32_t method, ossys_handle handle);
uint8_t ossys_r_u8(void);
uint16_t ossys_r_u16(void);
uint32_t ossys_r_u32(void);
uint64_t ossys_r_u64(void);
float ossys_r_f32(void);
double ossys_r_f64(void);
ossys_bytes ossys_r_bytes(void);
/* The next list<u8> copied into `to`, which has room for `room` bytes (a longer one marks the reply bad), and not kept:
   its length. For a large read made again and again, whose bytes would otherwise last until ossys_release(). */
uint32_t ossys_r_bytes_to(void *to, uint32_t room);
const char *ossys_r_string(void);
/* A list's length, or 0 (and the reply marked bad) if the rest of the reply could not hold so many. */
uint32_t ossys_r_count(void);
/* Whether everything read so far was there to read. */
bool ossys_r_ok(void);
#define ossys_r_bool() (ossys_r_u8() != 0)
#define ossys_r_s8() ((int8_t)ossys_r_u8())
#define ossys_r_s16() ((int16_t)ossys_r_u16())
#define ossys_r_s32() ((int32_t)ossys_r_u32())
#define ossys_r_s64() ((int64_t)ossys_r_u64())
#define ossys_r_char() ossys_r_u32()

#endif
