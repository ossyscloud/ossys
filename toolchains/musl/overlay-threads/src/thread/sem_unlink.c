/* sem_unlink on OSSys: the name is the system's (src/internal/ossys_sem.h). Written for OSSys, in
 * place of musl's, which unlinks /dev/shm/sem.NAME. */
#include <semaphore.h>
#include <limits.h>
#include <errno.h>
#include "syscall.h"
#include "ossys_sem.h"

int sem_unlink(const char *name)
{
	char buf[NAME_MAX + 1];
	if (!(name = __ossys_sem_name(name, buf))) return -1;
	return syscall(OSSYS_SYS_sem, OSSYS_SEM_UNLINK, name);
}
