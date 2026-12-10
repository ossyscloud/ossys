/* ossys: posix_spawn (and so posix_spawnp, system and popen) is first asked of the system
   (the kernel starts the child): the POSIX personality works out what the child
   is to hold (this process's descriptors that are not close-on-exec, after the file actions; the
   signal mask and what is ignored, as the attributes change them; the working directory, the
   session and the terminal) and the kernel starts the program as a child, from its file, with no
   copy of this process. The call is OSSys's own, OSSYS_SYS_spawn:

     spawn(path, argv, envp, ops, count, extra)

   `ops` is `count` file actions in the order they are to happen, six words each (struct
   ossys_fdop); `extra` is seven words: the attributes' flags, process group, the low and high
   words of the signals to default and of the mask, and the PATH to search (0: `path` is the
   program, as posix_spawn has it). It returns the child's pid, or minus an errno, which is
   posix_spawn's own result (ENOENT for a program that is not there, as on Linux).

   -ENOSYS says the personality does not do this one that way (packages/personalities/src/posix.ts
   says which: an fchdir action and a few kinds of open, mostly). Then it is done as it always was,
   by musl's own code, below unchanged but for one call: musl makes the child by
   clone(CLONE_VM|CLONE_VFORK), which here is a fork, made by __ossys_spawn_fork
   (src/process/wasm32/__ossys_spawn_fork.c) and not by __clone, so that a program with threads
   that never spawns does not import fork (and is not made larger and slower by Asyncify for it). */
#define _GNU_SOURCE
#include <spawn.h>
#include <sched.h>
#include <unistd.h>
#include <signal.h>
#include <fcntl.h>
#include <errno.h>
#include <stdlib.h>
#include <sys/wait.h>
#include "syscall.h"
#include "lock.h"

int __ossys_spawn_fork(int (*)(void *), void *);
#include "pthread_impl.h"
#include "fdop.h"

#define OSSYS_SYS_spawn 1101

struct ossys_fdop {
	long cmd, fd, srcfd, oflag, mode;
	const char *path;
};

static long direct(const char *path, const posix_spawn_file_actions_t *fa,
	const posix_spawnattr_t *attr, char *const argv[], char *const envp[])
{
	struct fdop *op, *first = 0;
	size_t n = 0, i = 0;

	/* The list is kept newest first; the actions happen oldest first. */
	if (fa) for (op = fa->__actions; op; op = op->next) {
		first = op;
		n++;
	}
	struct ossys_fdop ops[n + 1];
	for (op = first; op; op = op->prev, i++) {
		ops[i].cmd = op->cmd;
		ops[i].fd = op->fd;
		ops[i].srcfd = op->srcfd;
		ops[i].oflag = op->oflag;
		ops[i].mode = op->mode;
		/* (Only these two were given room for a path.) */
		ops[i].path = op->cmd == FDOP_OPEN || op->cmd == FDOP_CHDIR ? op->path : 0;
	}

	/* posix_spawnp is posix_spawn with __fn set: the program is looked for as execvp would. */
	const char *search = 0;
	if (attr->__fn) {
		search = getenv("PATH");
		if (!search) search = "/usr/local/bin:/bin:/usr/bin";
	}
	long extra[7] = {
		attr->__flags, attr->__pgrp,
		attr->__def.__bits[0], attr->__def.__bits[1],
		attr->__mask.__bits[0], attr->__mask.__bits[1],
		(long)search,
	};
	return __syscall(OSSYS_SYS_spawn, path, argv, envp, ops, n, extra);
}

struct args {
	int p[2];
	sigset_t oldmask;
	const char *path;
	const posix_spawn_file_actions_t *fa;
	const posix_spawnattr_t *restrict attr;
	char *const *argv, *const *envp;
};

static int __sys_dup2(int old, int new)
{
#ifdef SYS_dup2
	return __syscall(SYS_dup2, old, new);
#else
	return __syscall(SYS_dup3, old, new, 0);
#endif
}

static int child(void *args_vp)
{
	int i, ret;
	struct sigaction sa = {0};
	struct args *args = args_vp;
	int p = args->p[1];
	const posix_spawn_file_actions_t *fa = args->fa;
	const posix_spawnattr_t *restrict attr = args->attr;
	sigset_t hset;

	close(args->p[0]);

	/* All signal dispositions must be either SIG_DFL or SIG_IGN
	 * before signals are unblocked. Otherwise a signal handler
	 * from the parent might get run in the child while sharing
	 * memory, with unpredictable and dangerous results. To
	 * reduce overhead, sigaction has tracked for us which signals
	 * potentially have a signal handler. */
	__get_handler_set(&hset);
	for (i=1; i<_NSIG; i++) {
		if ((attr->__flags & POSIX_SPAWN_SETSIGDEF)
		     && sigismember(&attr->__def, i)) {
			sa.sa_handler = SIG_DFL;
		} else if (sigismember(&hset, i)) {
			if (i-32<3U) {
				sa.sa_handler = SIG_IGN;
			} else {
				__libc_sigaction(i, 0, &sa);
				if (sa.sa_handler==SIG_IGN) continue;
				sa.sa_handler = SIG_DFL;
			}
		} else {
			continue;
		}
		__libc_sigaction(i, &sa, 0);
	}

	if (attr->__flags & POSIX_SPAWN_SETSID)
		if ((ret=__syscall(SYS_setsid)) < 0)
			goto fail;

	if (attr->__flags & POSIX_SPAWN_SETPGROUP)
		if ((ret=__syscall(SYS_setpgid, 0, attr->__pgrp)))
			goto fail;

	/* Use syscalls directly because the library functions attempt
	 * to do a multi-threaded synchronized id-change, which would
	 * trash the parent's state. */
	if (attr->__flags & POSIX_SPAWN_RESETIDS)
		if ((ret=__syscall(SYS_setgid, __syscall(SYS_getgid))) ||
		    (ret=__syscall(SYS_setuid, __syscall(SYS_getuid))) )
			goto fail;

	if (fa && fa->__actions) {
		struct fdop *op;
		int fd;
		for (op = fa->__actions; op->next; op = op->next);
		for (; op; op = op->prev) {
			/* It's possible that a file operation would clobber
			 * the pipe fd used for synchronizing with the
			 * parent. To avoid that, we dup the pipe onto
			 * an unoccupied fd. */
			if (op->fd == p) {
				ret = __syscall(SYS_dup, p);
				if (ret < 0) goto fail;
				__syscall(SYS_close, p);
				p = ret;
			}
			switch(op->cmd) {
			case FDOP_CLOSE:
				__syscall(SYS_close, op->fd);
				break;
			case FDOP_DUP2:
				fd = op->srcfd;
				if (fd == p) {
					ret = -EBADF;
					goto fail;
				}
				if (fd != op->fd) {
					if ((ret=__sys_dup2(fd, op->fd))<0)
						goto fail;
				} else {
					ret = __syscall(SYS_fcntl, fd, F_GETFD);
					ret = __syscall(SYS_fcntl, fd, F_SETFD,
					                ret & ~FD_CLOEXEC);
					if (ret<0)
						goto fail;
				}
				break;
			case FDOP_OPEN:
				fd = __sys_open(op->path, op->oflag, op->mode);
				if ((ret=fd) < 0) goto fail;
				if (fd != op->fd) {
					if ((ret=__sys_dup2(fd, op->fd))<0)
						goto fail;
					__syscall(SYS_close, fd);
				}
				break;
			case FDOP_CHDIR:
				ret = __syscall(SYS_chdir, op->path);
				if (ret<0) goto fail;
				break;
			case FDOP_FCHDIR:
				ret = __syscall(SYS_fchdir, op->fd);
				if (ret<0) goto fail;
				break;
			}
		}
	}

	/* Close-on-exec flag may have been lost if we moved the pipe
	 * to a different fd. We don't use F_DUPFD_CLOEXEC above because
	 * it would fail on older kernels and atomicity is not needed --
	 * in this process there are no threads or signal handlers. */
	__syscall(SYS_fcntl, p, F_SETFD, FD_CLOEXEC);

	pthread_sigmask(SIG_SETMASK, (attr->__flags & POSIX_SPAWN_SETSIGMASK)
		? &attr->__mask : &args->oldmask, 0);

	int (*exec)(const char *, char *const *, char *const *) =
		attr->__fn ? (int (*)())attr->__fn : execve;

	exec(args->path, args->argv, args->envp);
	ret = -errno;

fail:
	/* Since sizeof errno < PIPE_BUF, the write is atomic. */
	ret = -ret;
	if (ret) {
		int r;
		do r = __syscall(SYS_write, p, &ret, sizeof ret);
		while (r<0 && r!=-EPIPE);
	}
	_exit(127);
}


int posix_spawn(pid_t *restrict res, const char *restrict path,
	const posix_spawn_file_actions_t *fa,
	const posix_spawnattr_t *restrict attr,
	char *const argv[restrict], char *const envp[restrict])
{
	pid_t pid;
	int ec=0, cs;
	struct args args;

	args.attr = attr ? attr : &(const posix_spawnattr_t){0};

	/* ossys: the system starts the child itself, if it can. */
	long made = direct(path, fa, args.attr, argv, envp);
	if (made != -ENOSYS) {
		if (made < 0) return -made;
		if (res) *res = made;
		return 0;
	}

	pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, &cs);

	args.path = path;
	args.fa = fa;
	args.argv = argv;
	args.envp = envp;
	pthread_sigmask(SIG_BLOCK, SIGALL_SET, &args.oldmask);

	/* The lock guards both against seeing a SIGABRT disposition change
	 * by abort and against leaking the pipe fd to fork-without-exec. */
	LOCK(__abort_lock);

	if (pipe2(args.p, O_CLOEXEC)) {
		UNLOCK(__abort_lock);
		ec = errno;
		goto fail;
	}

	pid = __ossys_spawn_fork(child, &args);
	close(args.p[1]);
	UNLOCK(__abort_lock);

	if (pid > 0) {
		if (read(args.p[0], &ec, sizeof ec) != sizeof ec) ec = 0;
		else waitpid(pid, &(int){0}, 0);
	} else {
		ec = -pid;
	}

	close(args.p[0]);

	if (!ec && res) *res = pid;

fail:
	pthread_sigmask(SIG_SETMASK, &args.oldmask, 0);
	pthread_setcancelstate(cs, 0);

	return ec;
}
