/* musl's sem_getvalue (MIT; see musl's COPYRIGHT), with one addition for OSSys: a named
 * semaphore is the system's (src/internal/ossys_sem.h). */
#include <semaphore.h>
#include <limits.h>
#include "ossys_sem.h"

int sem_getvalue(sem_t *restrict sem, int *restrict valp)
{
	if (OSSYS_SEM_IS_NAMED(sem)) return __ossys_sem_value(sem, valp);
	int val = sem->__val[0];
	*valp = val & SEM_VALUE_MAX;
	return 0;
}
