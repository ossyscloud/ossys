#include <stdint.h>

uintptr_t __ossys_thread_pointer;

int __set_thread_area(void *p)
{
	__ossys_thread_pointer = (uintptr_t)p;
	return 0;
}
