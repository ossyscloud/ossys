/* musl's sem_trywait (MIT; see musl's COPYRIGHT), with one addition for OSSys: a named
 * semaphore is the system's (src/internal/ossys_sem.h). */
#include <semaphore.h>
#include <limits.h>
#include "pthread_impl.h"
#include "ossys_sem.h"

int sem_trywait(sem_t *sem)
{
	int val;
	if (OSSYS_SEM_IS_NAMED(sem)) return __ossys_sem_wait(sem, 0, 1);
	while ((val=sem->__val[0]) & SEM_VALUE_MAX) {
		if (a_cas(sem->__val, val, val-1)==val) return 0;
	}
	errno = EAGAIN;
	return -1;
}
