/* Named semaphores on OSSys, written for OSSys.
 * Processes share no memory, so a named semaphore is kept by the system (the Sync module's
 * ossys:sync/semaphores) and reached through OSSys's own system call, OSSYS_SYS_sem, which the
 * POSIX personality answers (packages/personalities/src/posix.ts). A named semaphore's sem_t is
 * only the process's note of its handle: __val[2] says it is one (sem_init puts 0 or 128 there,
 * its private flag), __val[3] is the handle, __val[4] how many sem_open calls it answers. */
#ifndef OSSYS_SEM_H
#define OSSYS_SEM_H

#include <semaphore.h>
#include <time.h>
#include "features.h"

#define OSSYS_SYS_sem 1100
#define OSSYS_SEM_NAMED 0x4f53454d

enum { OSSYS_SEM_OPEN, OSSYS_SEM_CLOSE, OSSYS_SEM_UNLINK, OSSYS_SEM_WAIT, OSSYS_SEM_POST, OSSYS_SEM_VALUE };

#define OSSYS_SEM_IS_NAMED(s) ((s)->__val[2] == OSSYS_SEM_NAMED)

hidden int __ossys_sem_wait(sem_t *, const struct timespec *, int);
hidden int __ossys_sem_post(sem_t *);
hidden int __ossys_sem_value(sem_t *, int *);
hidden const char *__ossys_sem_name(const char *, char *);

#endif
