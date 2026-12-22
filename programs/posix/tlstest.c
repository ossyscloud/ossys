// build: -pthread
/* tlstest: a large thread-local block (400 KB) in a program with threads. Each new thread's block is
   counted in the mapping made for its stack (overlay-threads' __set_thread_area.c and clone.c), so
   it is apart from the stack, the stack is the size asked for, and neither runs over the other or
   into memory beside it. Three threads (one with musl's default stack, two with 256 KB) each fill
   their block, use most of their stack, and read the block back; a mapping made before them is
   checked untouched. Prints "tlstest: all passed", or what went wrong. */
#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>

#define BIG (400 * 1024)
static _Thread_local unsigned char block[BIG];
static unsigned char *canary;
static int failures;

static int deep(int n)
{
	volatile unsigned char pad[1024];
	memset((void *)pad, n, sizeof pad);
	return n ? deep(n - 1) + pad[n % 1024] : 0;
}

static void *run(void *arg)
{
	int id = (int)(long)arg, use = id ? 200 : 80; /* KB of stack: of 256 KB, or of the default 128 KB */
	pthread_attr_t a;
	void *low;
	size_t size;
	pthread_getattr_np(pthread_self(), &a);
	pthread_attr_getstack(&a, &low, &size);
	unsigned char *b = block;
	int apart = b + BIG <= (unsigned char *)low || b >= (unsigned char *)low + size;
	memset(block, 0x10 + id, BIG);
	deep(use);
	size_t bad = 0;
	for (size_t i = 0; i < BIG; i++) bad += block[i] != 0x10 + id;
	if (!apart || bad || size < (id ? 256u : 128u) * 1024) {
		printf("FAIL thread %d: stack %zu bytes, block %s it, %zu bytes of the block changed\n", id, size, apart ? "apart from" : "inside", bad);
		failures++;
	}
	return 0;
}

int main(void)
{
	canary = mmap(0, 1 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	memset(canary, 0x5a, 1 << 20);
	memset(block, 1, BIG);
	pthread_t t[3];
	pthread_attr_t a;
	pthread_attr_init(&a);
	pthread_attr_setstacksize(&a, 256 * 1024);
	for (long i = 0; i < 3; i++) pthread_create(&t[i], i ? &a : 0, run, (void *)i);
	for (int i = 0; i < 3; i++) pthread_join(t[i], 0);
	size_t hit = 0;
	for (size_t i = 0; i < 1 << 20; i++) hit += canary[i] != 0x5a;
	for (size_t i = 0; i < BIG; i++) hit += block[i] != 1;
	if (hit) { printf("FAIL %zu bytes of the main thread's block or of a mapping beside changed\n", hit); failures++; }
	if (!failures) printf("tlstest: all passed\n");
	return failures != 0;
}
