/* ossys: vfork is fork. The child gets its own copy of memory rather than borrowing the parent's. */
#include <unistd.h>

pid_t vfork(void)
{
	return fork();
}
