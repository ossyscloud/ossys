/* musl's sem_post (MIT; see musl's COPYRIGHT), with one addition for OSSys: a named semaphore
 * is the system's (src/internal/ossys_sem.h). */
#include <semaphore.h>
#include <limits.h>
#include "pthread_impl.h"
#include "ossys_sem.h"

int sem_post(sem_t *sem)
{
	int val, new, waiters, priv = sem->__val[2];
	if (OSSYS_SEM_IS_NAMED(sem)) return __ossys_sem_post(sem);
	do {
		val = sem->__val[0];
		waiters = sem->__val[1];
		if ((val & SEM_VALUE_MAX) == SEM_VALUE_MAX) {
			errno = EOVERFLOW;
			return -1;
		}
		new = val + 1;
		if (waiters <= 1)
			new &= ~0x80000000;
	} while (a_cas(sem->__val, val, new) != val);
	if (val<0) __wake(sem->__val, waiters>1 ? 1 : -1, priv);
	return 0;
}
