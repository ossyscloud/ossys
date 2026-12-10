/* musl's sem_timedwait (MIT; see musl's COPYRIGHT), with one addition for OSSys: a named
 * semaphore is the system's, and its wait is OSSys's call (src/internal/ossys_sem.h). */
#include <semaphore.h>
#include <limits.h>
#include "pthread_impl.h"
#include "ossys_sem.h"

static void cleanup(void *p)
{
	a_dec(p);
}

int sem_timedwait(sem_t *restrict sem, const struct timespec *restrict at)
{
	pthread_testcancel();

	if (OSSYS_SEM_IS_NAMED(sem)) {
		if (!__ossys_sem_wait(sem, 0, 1)) return 0;
		if (errno != EAGAIN) return -1;
		if (at && (at->tv_nsec < 0 || at->tv_nsec >= 1000000000)) {
			errno = EINVAL;
			return -1;
		}
		return __ossys_sem_wait(sem, at, 0);
	}

	if (!sem_trywait(sem)) return 0;

	int spins = 100;
	while (spins-- && !(sem->__val[0] & SEM_VALUE_MAX) && !sem->__val[1])
		a_spin();

	while (sem_trywait(sem)) {
		int r, priv = sem->__val[2];
		a_inc(sem->__val+1);
		a_cas(sem->__val, 0, 0x80000000);
		pthread_cleanup_push(cleanup, (void *)(sem->__val+1));
		r = __timedwait_cp(sem->__val, 0x80000000, CLOCK_REALTIME, at, priv);
		pthread_cleanup_pop(1);
		if (r) {
			errno = r;
			return -1;
		}
	}
	return 0;
}
