#include <stddef.h>

_Noreturn void __unmapself(void *base, size_t size)
{
	(void)base; (void)size;
	__builtin_trap();
}
