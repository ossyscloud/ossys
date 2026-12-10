// build: -pthread
/* ctortest: a program's static constructors run once, after the C library has been set up (malloc
   and getenv work in them), and never again: not for a signal handler, a new thread or a forked
   child. And a main that takes the environment as a third argument is given it. (Both are crt1's:
   toolchains/musl/overlay/crt/wasm32/crt1.c and overlay/src/env/wasm32/__main_void.c.) */
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static int runs;
static char *home;

__attribute__((constructor)) static void made(void)
{
	runs++;
	const char *h = getenv("HOME");
	char *p = malloc(64);
	if (p && h) { snprintf(p, 64, "%s", h); home = p; }
}

static volatile int handled;
static void on_usr1(int sig) { (void)sig; handled = runs; }
static void *in_thread(void *arg) { (void)arg; return (void *)(long)runs; }

int main(int argc, char **argv, char **envp)
{
	(void)argc; (void)argv;
	printf("constructor ran %d time(s), HOME=%s\n", runs, home ? home : "(none)");
	printf("third argument: %s\n", envp && envp == environ && envp[0] ? "the environment" : "wrong");
	signal(SIGUSR1, on_usr1);
	raise(SIGUSR1);
	printf("in a signal handler: %d\n", handled);
	pthread_t t;
	void *r = 0;
	if (pthread_create(&t, 0, in_thread, 0) == 0) pthread_join(t, &r);
	printf("in a thread: %ld\n", (long)r);
	fflush(stdout);
	pid_t p = fork();
	if (p == 0) _exit(runs);
	int st = 0;
	waitpid(p, &st, 0);
	printf("in a forked child: %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
	printf("at the end: %d\n", runs);
	return 0;
}
