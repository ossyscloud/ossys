/* sem_open and sem_close on OSSys: the semaphore is the system's (src/internal/ossys_sem.h), and
 * this keeps the table that makes a second sem_open of the same semaphore give the same sem_t,
 * as POSIX asks. Written for OSSys, in place of musl's, which maps /dev/shm/sem.NAME. */
#include <semaphore.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <string.h>
#include <errno.h>
#include <stdlib.h>
#include "syscall.h"
#include "lock.h"
#include "fork_impl.h"
#include "ossys_sem.h"

#define malloc __libc_malloc
#define free __libc_free

static sem_t *table[SEM_NSEMS_MAX];
static volatile int lock[1];
volatile int *const __sem_open_lockptr = lock;

/* A POSIX name as the system knows it: without its leading slashes, not empty, no other slash,
 * not "." or "..", and short enough that Linux's "sem." prefix would still fit. */
const char *__ossys_sem_name(const char *name, char *buf)
{
	size_t n;
	while (*name == '/') name++;
	if (*(name + strcspn(name, "/")) || !*name || !strcmp(name, ".") || !strcmp(name, "..")) {
		errno = EINVAL;
		return 0;
	}
	if ((n = strlen(name)) > NAME_MAX - 4) {
		errno = ENAMETOOLONG;
		return 0;
	}
	memcpy(buf, name, n + 1);
	return buf;
}

sem_t *sem_open(const char *name, int flags, ...)
{
	char buf[NAME_MAX + 1];
	unsigned mode = 0, value = 0;
	int h, i, slot = -1;
	sem_t *sem;

	if (!(name = __ossys_sem_name(name, buf))) return SEM_FAILED;
	if (flags & O_CREAT) {
		va_list ap;
		va_start(ap, flags);
		mode = va_arg(ap, mode_t) & 0777;
		value = va_arg(ap, unsigned);
		va_end(ap);
		if (value > SEM_VALUE_MAX) {
			errno = EINVAL;
			return SEM_FAILED;
		}
	}
	/* The personality gives the handle it already has if this process has the semaphore open. */
	h = __syscall(OSSYS_SYS_sem, OSSYS_SEM_OPEN, name, flags & (O_CREAT|O_EXCL), mode, value);
	if (h < 0) {
		errno = -h;
		return SEM_FAILED;
	}
	LOCK(lock);
	for (i = 0; i < SEM_NSEMS_MAX; i++) {
		if (table[i] && table[i]->__val[3] == h) {
			table[i]->__val[4]++;
			UNLOCK(lock);
			return table[i];
		}
		if (!table[i] && slot < 0) slot = i;
	}
	if (slot < 0 || !(sem = malloc(sizeof *sem))) {
		UNLOCK(lock);
		__syscall(OSSYS_SYS_sem, OSSYS_SEM_CLOSE, h);
		errno = slot < 0 ? EMFILE : ENOMEM;
		return SEM_FAILED;
	}
	memset(sem, 0, sizeof *sem);
	sem->__val[2] = OSSYS_SEM_NAMED;
	sem->__val[3] = h;
	sem->__val[4] = 1;
	table[slot] = sem;
	UNLOCK(lock);
	return sem;
}

int sem_close(sem_t *sem)
{
	int i;
	LOCK(lock);
	for (i = 0; i < SEM_NSEMS_MAX && table[i] != sem; i++);
	if (i == SEM_NSEMS_MAX) {
		UNLOCK(lock);
		errno = EINVAL;
		return -1;
	}
	if (--sem->__val[4]) {
		UNLOCK(lock);
		return 0;
	}
	table[i] = 0;
	UNLOCK(lock);
	__syscall(OSSYS_SYS_sem, OSSYS_SEM_CLOSE, sem->__val[3]);
	free(sem);
	return 0;
}

/* A wait (`at`: a CLOCK_REALTIME deadline, or none), or with `try` a look. A cancellation point. */
int __ossys_sem_wait(sem_t *sem, const struct timespec *at, int try)
{
	int r = try ? __syscall(OSSYS_SYS_sem, OSSYS_SEM_WAIT, sem->__val[3], 0, 1)
		: __syscall_cp(OSSYS_SYS_sem, OSSYS_SEM_WAIT, sem->__val[3], at, 0);
	if (r < 0) {
		errno = -r;
		return -1;
	}
	return 0;
}

int __ossys_sem_post(sem_t *sem)
{
	int r = __syscall(OSSYS_SYS_sem, OSSYS_SEM_POST, sem->__val[3]);
	if (r < 0) {
		errno = -r;
		return -1;
	}
	return 0;
}

int __ossys_sem_value(sem_t *sem, int *valp)
{
	int r = __syscall(OSSYS_SYS_sem, OSSYS_SEM_VALUE, sem->__val[3]);
	if (r < 0) {
		errno = -r;
		return -1;
	}
	*valp = r;
	return 0;
}
