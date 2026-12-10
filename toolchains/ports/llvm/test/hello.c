#include <stdio.h>
#include <string.h>

static unsigned sum(const char *s)
{
	unsigned n = 0;
	while (*s) n = n * 31 + (unsigned char)*s++;
	return n;
}

int main(int argc, char **argv)
{
	const char *who = argc > 1 ? argv[1] : "world";
	printf("hello, %s, from a program compiled inside OSSys (%zu, %u)\n", who, strlen(who), sum(who));
	return 0;
}
