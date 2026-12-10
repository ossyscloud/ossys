# OSSys's changes to OpenSSH 10.6p2 (toolchains/ports/openssh/build.sh runs this in the unpacked tree).
#
# 1. Programs are started by posix_spawn (the kernel's), not by fork and exec: a fork copies the
#    whole process into a new worker, where posix_spawn starts the program afresh. ossys_spawn (added to
#    misc.c) does what each child did between fork and exec: standard descriptors, closes, signals put back
#    to their defaults. Its callers: scp's ssh and local cp (do_cmd, do_cmd2, do_local_cmd), sftp's ssh and
#    its !command, ProxyCommand (and so ProxyJump, which is ssh -W as a ProxyCommand) with and without
#    fd passing, LocalCommand, Match exec, misc.c's subprocess (KnownHostsCommand) and ssh-askpass.
#    What forks to go on in the background stays a fork (ssh -f, ControlPersist, ~&, ssh-agent).
# 2. ssh-agent's socket is in /tmp (as before OpenSSH 10.1), not ~/.ssh/agent: /home may be a Dropbox or
#    a host folder, which hold no sockets.
# 3. Keys on a filing system that keeps no modes (CloudFS's Dropbox, a host folder: their statfs f_type)
#    are not refused for their mode, which reads 0644 in a later session whatever was set.
# 4. ssh-keygen -R and the like keep known_hosts.old by link(2); where there are no links (CloudFS) it is
#    a copy.
# 5. A connection refused for want of the relay helper (ENETUNREACH, ENETDOWN: the browser alone reaches
#    only ports 80 and 443) says that the helper is needed. (-L and -D listen on a TCP port as OpenSSH
#    does: on loopback, reached by programs in OSSys alone.)
# 6. The multi-call program: sftp uses scp's showprogress and interrupted (sftp-client.c's), as they are
#    one program (build.sh).
import sys

src = sys.argv[1]


def sub(path, old, new, count=1):
    p = f"{src}/{path}"
    s = open(p).read()
    if s.count(old) != count:
        sys.exit(f"patch.py: {path}: expected {count} of:\n{old}")
    open(p, "w").write(s.replace(old, new))


def append(path, text):
    with open(f"{src}/{path}", "a") as f:
        f.write(text)


# ---- 1. ossys_spawn ----
append("misc.h", """
/* OSSys: posix_spawn in place of fork and exec (misc.c). */
#define OSSYS_DEVNULL (-2)
pid_t ossys_spawn(const char *, char *const [], char *const [], int, const int [3], const int *, const int *, int);
int ossys_modes_kept(int);
""")
append("misc.c", r"""
/*
 * OSSys: starts a program by posix_spawn, which OSSys's kernel does, in place of fork and exec. fd[0..2]
 * become the child's standard input, output and error (-1: left as they are; OSSYS_DEVNULL: /dev/null);
 * descriptors given there above 2 are closed in the child after, and so is each of closes (ending in -1;
 * NULL for none). Signals in dfl (ending in 0; NULL for none), or every signal with dfl_all, are put back
 * to their default actions (handled ones are anyway, as at exec). envp NULL: this environment. search:
 * look the program up in PATH. Returns the pid, or -1 with errno set.
 */
#include <spawn.h>
#include <sys/vfs.h>
pid_t
ossys_spawn(const char *path, char *const argv[], char *const envp[], int search,
    const int fd[3], const int *closes, const int *dfl, int dfl_all)
{
	extern char **environ;
	posix_spawn_file_actions_t fa;
	posix_spawnattr_t attr;
	sigset_t set;
	pid_t pid;
	int i, j, shut[8], nshut = 0, r;

	posix_spawn_file_actions_init(&fa);
	posix_spawnattr_init(&attr);
	for (i = 0; fd != NULL && i < 3; i++) {
		if (fd[i] == OSSYS_DEVNULL)
			posix_spawn_file_actions_addopen(&fa, i, _PATH_DEVNULL, O_RDWR, 0);
		else if (fd[i] >= 0 && fd[i] != i)
			posix_spawn_file_actions_adddup2(&fa, fd[i], i);
		if (fd != NULL && fd[i] > 2)
			shut[nshut++] = fd[i];
	}
	for (i = 0; closes != NULL && closes[i] != -1 && nshut < 8; i++)
		if (closes[i] > 2)
			shut[nshut++] = closes[i];
	for (i = 0; i < nshut; i++) {
		for (j = 0; j < i && shut[j] != shut[i]; j++)
			;
		if (j == i)
			posix_spawn_file_actions_addclose(&fa, shut[i]);
	}
	sigemptyset(&set);
	if (dfl_all) {
		for (i = 1; i < NSIG; i++)
			if (i != SIGKILL && i != SIGSTOP)
				sigaddset(&set, i);
	}
	for (i = 0; dfl != NULL && dfl[i] != 0; i++)
		sigaddset(&set, dfl[i]);
	posix_spawnattr_setsigdefault(&attr, &set);
	posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGDEF);
	r = (search ? posix_spawnp : posix_spawn)(&pid, path, &fa, &attr, argv,
	    envp != NULL ? envp : environ);
	posix_spawn_file_actions_destroy(&fa);
	posix_spawnattr_destroy(&attr);
	if (r != 0) {
		errno = r;
		return -1;
	}
	return pid;
}

/*
 * OSSys: whether the filing system an open file is on keeps file modes. CloudFS (a Dropbox) and a host
 * folder keep them for the session only: a file of an earlier session reads 0644, whatever was set.
 */
int
ossys_modes_kept(int fd)
{
	struct statfs sf;

	if (fstatfs(fd, &sf) == -1)
		return 1;
	return sf.f_type != 0x434c4653 /* "CLFS" */ && sf.f_type != 0x48534653 /* "HSFS" */;
}
""")

# scp: its local cp, and ssh (twice: the second for remote-to-remote copies).
sub("scp.c", """	if ((pid = fork()) == -1)
		fatal("do_local_cmd: fork: %s", strerror(errno));

	if (pid == 0) {
		execvp(a->list[0], a->list);
		perror(a->list[0]);
		exit(1);
	}
""", """	if ((pid = ossys_spawn(a->list[0], a->list, NULL, 1, NULL, NULL, NULL, 0)) == -1) {
		perror(a->list[0]);
		return (-1);
	}
""")
sub("scp.c", """	/* Fork a child to execute the command on the remote host using ssh. */
	*pid = fork();
	switch (*pid) {
	case -1:
		fatal("fork: %s", strerror(errno));
	case 0:
		/* Child. */
#ifdef USE_PIPES
		if (dup2(pin[0], STDIN_FILENO) == -1 ||
		    dup2(pout[1], STDOUT_FILENO) == -1) {
			error("dup2: %s", strerror(errno));
			_exit(1);
		}
		close(pin[0]);
		close(pin[1]);
		close(pout[0]);
		close(pout[1]);
#else
		if (dup2(sv[0], STDIN_FILENO) == -1 ||
		    dup2(sv[0], STDOUT_FILENO) == -1) {
			error("dup2: %s", strerror(errno));
			_exit(1);
		}
		close(sv[0]);
		close(sv[1]);
#endif
		replacearg(&args, 0, "%s", program);
		if (port != -1) {
			addargs(&args, "-p");
			addargs(&args, "%d", port);
		}
		if (remuser != NULL) {
			addargs(&args, "-l");
			addargs(&args, "%s", remuser);
		}
		if (subsystem)
			addargs(&args, "-s");
		addargs(&args, "--");
		addargs(&args, "%s", host);
		addargs(&args, "%s", cmd);

		execvp(program, args.list);
		perror(program);
		_exit(1);
	default:
""", """	/* OSSys: ssh started by posix_spawn, with its own copy of the arguments. */
	{
		arglist a;
		u_int i;
#ifdef USE_PIPES
		int fds[3] = { pin[0], pout[1], -1 }, closes[3] = { pin[1], pout[0], -1 };
#else
		int fds[3] = { sv[0], sv[0], -1 }, closes[2] = { sv[1], -1 };
#endif

		memset(&a, 0, sizeof(a));
		for (i = 0; i < args.num; i++)
			addargs(&a, "%s", args.list[i]);
		replacearg(&a, 0, "%s", program);
		if (port != -1) {
			addargs(&a, "-p");
			addargs(&a, "%d", port);
		}
		if (remuser != NULL) {
			addargs(&a, "-l");
			addargs(&a, "%s", remuser);
		}
		if (subsystem)
			addargs(&a, "-s");
		addargs(&a, "--");
		addargs(&a, "%s", host);
		addargs(&a, "%s", cmd);
		*pid = ossys_spawn(program, a.list, NULL, 1, fds, closes, NULL, 0);
		freeargs(&a);
		if (*pid == -1)
			fatal("%s: %s", program, strerror(errno));
	}
	{
""")
sub("scp.c", """	/* Fork a child to execute the command on the remote host using ssh. */
	pid = fork();
	if (pid == 0) {
		if (dup2(fdin, 0) == -1)
			perror("dup2");
		if (dup2(fdout, 1) == -1)
			perror("dup2");

		replacearg(&args, 0, "%s", ssh_program);
		if (port != -1) {
			addargs(&args, "-p");
			addargs(&args, "%d", port);
		}
		if (remuser != NULL) {
			addargs(&args, "-l");
			addargs(&args, "%s", remuser);
		}
		addargs(&args, "-oBatchMode=yes");
		addargs(&args, "--");
		addargs(&args, "%s", host);
		addargs(&args, "%s", cmd);

		execvp(ssh_program, args.list);
		perror(ssh_program);
		exit(1);
	} else if (pid == -1) {
		fatal("fork: %s", strerror(errno));
	}
""", """	/* OSSys: ssh started by posix_spawn, with its own copy of the arguments. */
	{
		arglist a;
		u_int i;
		int fds[3] = { fdin, fdout, -1 };

		memset(&a, 0, sizeof(a));
		for (i = 0; i < args.num; i++)
			addargs(&a, "%s", args.list[i]);
		replacearg(&a, 0, "%s", ssh_program);
		if (port != -1) {
			addargs(&a, "-p");
			addargs(&a, "%d", port);
		}
		if (remuser != NULL) {
			addargs(&a, "-l");
			addargs(&a, "%s", remuser);
		}
		addargs(&a, "-oBatchMode=yes");
		addargs(&a, "--");
		addargs(&a, "%s", host);
		addargs(&a, "%s", cmd);
		pid = ossys_spawn(ssh_program, a.list, NULL, 1, fds, NULL, NULL, 0);
		freeargs(&a);
		if (pid == -1)
			fatal("%s: %s", ssh_program, strerror(errno));
	}
""")

# sftp: its !command, and ssh (which ignores SIGINT, so that ^C interrupts a command and not the session).
sub("sftp.c", """	if ((pid = fork()) == -1)
		fatal("Couldn't fork: %s", strerror(errno));

	if (pid == 0) {
		if (args) {
			debug3("Executing %s -c \\"%s\\"", shell, args);
			execl(shell, shell, "-c", args, (char *)NULL);
		} else {
			debug3("Executing %s", shell);
			execl(shell, shell, (char *)NULL);
		}
		fprintf(stderr, "Couldn't execute \\"%s\\": %s\\n", shell,
		    strerror(errno));
		_exit(1);
	}
""", """	{
		char *argv[4] = { shell, args ? "-c" : NULL, (char *)args, NULL };

		debug3("Executing %s%s%s%s", shell, args ? " -c \\"" : "", args ? args : "", args ? "\\"" : "");
		if ((pid = ossys_spawn(shell, argv, NULL, 0, NULL, NULL, NULL, 0)) == -1) {
			fprintf(stderr, "Couldn't execute \\"%s\\": %s\\n", shell,
			    strerror(errno));
			return;
		}
	}
""")
sub("sftp.c", """	if ((sshpid = fork()) == -1)
		fatal("fork: %s", strerror(errno));
	else if (sshpid == 0) {
		if ((dup2(c_in, STDIN_FILENO) == -1) ||
		    (dup2(c_out, STDOUT_FILENO) == -1)) {
			fprintf(stderr, "dup2: %s\\n", strerror(errno));
			_exit(1);
		}
		close(*in);
		close(*out);
		close(c_in);
		close(c_out);

		/*
		 * The underlying ssh is in the same process group, so we must
		 * ignore SIGINT if we want to gracefully abort commands,
		 * otherwise the signal will make it to the ssh process and
		 * kill it too.  Contrawise, since sftp sends SIGTERMs to the
		 * underlying ssh, it must *not* ignore that signal.
		 */
		ssh_signal(SIGINT, SIG_IGN);
		ssh_signal(SIGTERM, SIG_DFL);
		execvp(path, args);
		fprintf(stderr, "exec: %s: %s\\n", path, strerror(errno));
		_exit(1);
	}
""", """	/*
	 * The underlying ssh is in the same process group, so it must ignore
	 * SIGINT if commands are to be aborted gracefully, and must not ignore
	 * SIGTERM, which sftp sends it. (OSSys: posix_spawn; an ignored signal
	 * stays ignored in the child, so SIGINT is ignored here around it.)
	 */
	{
		int fds[3] = { c_in, c_out, -1 }, dfl[2] = { SIGTERM, 0 };

		ssh_signal(SIGINT, SIG_IGN);
		if ((sshpid = ossys_spawn(path, args, NULL, 1, fds, NULL, dfl, 0)) == -1)
			fatal("exec: %s: %s", path, strerror(errno));
	}
""")

# Match exec.
sub("readconf.c", """	/* Fork and execute the command. */
	if ((pid = fork()) == 0) {
		char *argv[4];

		if (stdfd_devnull(1, 1, 0) == -1)
			fatal_f("stdfd_devnull failed");
		closefrom(STDERR_FILENO + 1);

		argv[0] = shell;
		argv[1] = "-c";
		argv[2] = xstrdup(cmd);
		argv[3] = NULL;

		execv(argv[0], argv);
		error("Unable to execute '%.100s': %s", cmd, strerror(errno));
		/* Die with signal to make this error apparent to parent. */
		ssh_signal(SIGTERM, SIG_DFL);
		kill(getpid(), SIGTERM);
		_exit(1);
	}
	/* Parent. */
	if (pid == -1)
		fatal_f("fork: %.100s", strerror(errno));
""", """	/* OSSys: posix_spawn, standard input and output /dev/null. */
	{
		char *argv[4] = { shell, "-c", (char *)cmd, NULL };
		int fds[3] = { OSSYS_DEVNULL, OSSYS_DEVNULL, -1 };

		if ((pid = ossys_spawn(shell, argv, NULL, 0, fds, NULL, NULL, 0)) == -1) {
			error("Unable to execute '%.100s': %s", cmd, strerror(errno));
			return -1;
		}
	}
""")

# ProxyCommand, passing a descriptor back and not; LocalCommand.
sub("sshconnect.c", """	/* Fork and execute the proxy command. */
	if ((pid = fork()) == 0) {
		char *argv[10];

		close(sp[1]);
		/* Redirect stdin and stdout. */
		if (sp[0] != 0) {
			if (dup2(sp[0], 0) == -1)
				perror("dup2 stdin");
		}
		if (sp[0] != 1) {
			if (dup2(sp[0], 1) == -1)
				perror("dup2 stdout");
		}
		if (sp[0] >= 2)
			close(sp[0]);

		/*
		 * Stderr is left for non-ControlPersist connections is so
		 * error messages may be printed on the user's terminal.
		 */
		if (!debug_flag && options.control_path != NULL &&
		    options.control_persist && stdfd_devnull(0, 0, 1) == -1)
			error_f("stdfd_devnull failed");

		argv[0] = shell;
		argv[1] = "-c";
		argv[2] = command_string;
		argv[3] = NULL;

		/*
		 * Execute the proxy command.
		 * Note that we gave up any extra privileges above.
		 */
		execv(argv[0], argv);
		perror(argv[0]);
		exit(1);
	}
	/* Parent. */
	if (pid == -1)
		fatal("fork failed: %.100s", strerror(errno));
""", """	/*
	 * OSSys: the proxy command by posix_spawn. Stderr is left for
	 * non-ControlPersist connections so error messages may be printed on
	 * the user's terminal.
	 */
	{
		char *argv[4] = { shell, "-c", command_string, NULL };
		int fds[3] = { sp[0], sp[0], -1 }, closes[2] = { sp[1], -1 };

		if (!debug_flag && options.control_path != NULL &&
		    options.control_persist)
			fds[2] = OSSYS_DEVNULL;
		if ((pid = ossys_spawn(shell, argv, NULL, 0, fds, closes, NULL, 0)) == -1)
			fatal("%s: %.100s", shell, strerror(errno));
	}
""")
sub("sshconnect.c", """	/* Fork and execute the proxy command. */
	if ((pid = fork()) == 0) {
		char *argv[10];

		/* Redirect stdin and stdout. */
		close(pin[1]);
		if (pin[0] != 0) {
			if (dup2(pin[0], 0) == -1)
				perror("dup2 stdin");
			close(pin[0]);
		}
		close(pout[0]);
		if (dup2(pout[1], 1) == -1)
			perror("dup2 stdout");
		/* Cannot be 1 because pin allocated two descriptors. */
		close(pout[1]);

		/*
		 * Stderr is left for non-ControlPersist connections is so
		 * error messages may be printed on the user's terminal.
		 */
		if (!debug_flag && options.control_path != NULL &&
		    options.control_persist && stdfd_devnull(0, 0, 1) == -1)
			error_f("stdfd_devnull failed");

		argv[0] = shell;
		argv[1] = "-c";
		argv[2] = command_string;
		argv[3] = NULL;

		/*
		 * Execute the proxy command.  Note that we gave up any
		 * extra privileges above.
		 */
		ssh_signal(SIGPIPE, SIG_DFL);
		execv(argv[0], argv);
		perror(argv[0]);
		exit(1);
	}
	/* Parent. */
	if (pid == -1)
		fatal("fork failed: %.100s", strerror(errno));
	else
		proxy_command_pid = pid; /* save pid to clean up later */
""", """	/*
	 * OSSys: the proxy command by posix_spawn. Stderr is left for
	 * non-ControlPersist connections so error messages may be printed on
	 * the user's terminal.
	 */
	{
		char *argv[4] = { shell, "-c", command_string, NULL };
		int fds[3] = { pin[0], pout[1], -1 }, closes[3] = { pin[1], pout[0], -1 };
		int dfl[2] = { SIGPIPE, 0 };

		if (!debug_flag && options.control_path != NULL &&
		    options.control_persist)
			fds[2] = OSSYS_DEVNULL;
		if ((pid = ossys_spawn(shell, argv, NULL, 0, fds, closes, dfl, 0)) == -1)
			fatal("%s: %.100s", shell, strerror(errno));
		proxy_command_pid = pid; /* save pid to clean up later */
	}
""")
sub("sshconnect.c", """	pid = fork();
	if (pid == 0) {
		ssh_signal(SIGPIPE, SIG_DFL);
		debug3("Executing %s -c \\"%s\\"", shell, args);
		execl(shell, shell, "-c", args, (char *)NULL);
		error("Couldn't execute %s -c \\"%s\\": %s",
		    shell, args, strerror(errno));
		_exit(1);
	} else if (pid == -1)
		fatal("fork failed: %.100s", strerror(errno));
""", """	{
		char *argv[4] = { shell, "-c", (char *)args, NULL };
		int dfl[2] = { SIGPIPE, 0 };

		debug3("Executing %s -c \\"%s\\"", shell, args);
		if ((pid = ossys_spawn(shell, argv, NULL, 0, NULL, NULL, dfl, 0)) == -1) {
			error("Couldn't execute %s -c \\"%s\\": %s",
			    shell, args, strerror(errno));
			ssh_signal(SIGCHLD, osighand);
			return (1);
		}
	}
""")

# ssh-askpass, to ask and to notify. (SSH_ASKPASS_PROMPT is set in this process around the start.)
sub("readpass.c", """	osigchld = ssh_signal(SIGCHLD, SIG_DFL);
	if ((pid = fork()) == -1) {
		error_f("fork: %s", strerror(errno));
		ssh_signal(SIGCHLD, osigchld);
		return NULL;
	}
	if (pid == 0) {
		close(p[0]);
		if (dup2(p[1], STDOUT_FILENO) == -1)
			fatal_f("dup2: %s", strerror(errno));
		if (env_hint != NULL)
			setenv("SSH_ASKPASS_PROMPT", env_hint, 1);
		execlp(askpass, askpass, msg, (char *)NULL);
		fatal_f("exec(%s): %s", askpass, strerror(errno));
	}
""", """	osigchld = ssh_signal(SIGCHLD, SIG_DFL);
	{
		char *argv[3] = { askpass, (char *)msg, NULL };
		int fds[3] = { -1, p[1], -1 }, closes[2] = { p[0], -1 };

		if (env_hint != NULL)
			setenv("SSH_ASKPASS_PROMPT", env_hint, 1);
		pid = ossys_spawn(askpass, argv, NULL, 1, fds, closes, NULL, 0);
		if (env_hint != NULL)
			unsetenv("SSH_ASKPASS_PROMPT");
		if (pid == -1) {
			error_f("exec(%s): %s", askpass, strerror(errno));
			close(p[0]);
			close(p[1]);
			ssh_signal(SIGCHLD, osigchld);
			return NULL;
		}
	}
""")
sub("readpass.c", """	osigchld = ssh_signal(SIGCHLD, SIG_DFL);
	if ((pid = fork()) == -1) {
		error_f("fork: %s", strerror(errno));
		ssh_signal(SIGCHLD, osigchld);
		free(prompt);
		return NULL;
	}
	if (pid == 0) {
		if (stdfd_devnull(1, 1, 0) == -1)
			fatal_f("stdfd_devnull failed");
		closefrom(STDERR_FILENO + 1);
		setenv("SSH_ASKPASS_PROMPT", "none", 1); /* hint to UI */
		execlp(askpass, askpass, prompt, (char *)NULL);
		error_f("exec(%s): %s", askpass, strerror(errno));
		_exit(1);
		/* NOTREACHED */
	}
""", """	osigchld = ssh_signal(SIGCHLD, SIG_DFL);
	{
		char *argv[3] = { (char *)askpass, prompt, NULL };
		int fds[3] = { OSSYS_DEVNULL, OSSYS_DEVNULL, -1 };

		setenv("SSH_ASKPASS_PROMPT", "none", 1); /* hint to UI */
		pid = ossys_spawn(askpass, argv, NULL, 1, fds, NULL, NULL, 0);
		unsetenv("SSH_ASKPASS_PROMPT");
		if (pid == -1) {
			error_f("exec(%s): %s", askpass, strerror(errno));
			ssh_signal(SIGCHLD, osigchld);
			free(prompt);
			return NULL;
		}
	}
""")

# misc.c's subprocess (KnownHostsCommand): the same environment, descriptors and signals, by posix_spawn.
# (The child took the ids of the user it was given, which in the client is always the one running it.)
sub("misc.c", """	switch ((pid = fork())) {
	case -1: /* error */
		error("%s: fork: %s", tag, strerror(errno));
		close(p[0]);
		close(p[1]);
		return 0;
	case 0: /* child */
		/* Prepare a minimal environment for the child. */
		if ((flags & SSH_SUBPROCESS_PRESERVE_ENV) == 0) {
			nenv = 5;
			env = xcalloc(sizeof(*env), nenv);
			child_set_env(&env, &nenv, "PATH", _PATH_STDPATH);
			child_set_env(&env, &nenv, "USER", pw->pw_name);
			child_set_env(&env, &nenv, "LOGNAME", pw->pw_name);
			child_set_env(&env, &nenv, "HOME", pw->pw_dir);
			if ((cp = getenv("LANG")) != NULL)
				child_set_env(&env, &nenv, "LANG", cp);
		}

		for (i = 1; i < NSIG; i++)
			ssh_signal(i, SIG_DFL);

		if ((devnull = open(_PATH_DEVNULL, O_RDWR)) == -1) {
			error("%s: open %s: %s", tag, _PATH_DEVNULL,
			    strerror(errno));
			_exit(1);
		}
		if (dup2(devnull, STDIN_FILENO) == -1) {
			error("%s: dup2: %s", tag, strerror(errno));
			_exit(1);
		}

		/* Set up stdout as requested; leave stderr in place for now. */
		fd = -1;
		if ((flags & SSH_SUBPROCESS_STDOUT_CAPTURE) != 0)
			fd = p[1];
		else if ((flags & SSH_SUBPROCESS_STDOUT_DISCARD) != 0)
			fd = devnull;
		if (fd != -1 && dup2(fd, STDOUT_FILENO) == -1) {
			error("%s: dup2: %s", tag, strerror(errno));
			_exit(1);
		}
		closefrom(STDERR_FILENO + 1);

		if (geteuid() == 0 &&
		    initgroups(pw->pw_name, pw->pw_gid) == -1) {
			error("%s: initgroups(%s, %u): %s", tag,
			    pw->pw_name, (u_int)pw->pw_gid, strerror(errno));
			_exit(1);
		}
		if (setresgid(pw->pw_gid, pw->pw_gid, pw->pw_gid) == -1) {
			error("%s: setresgid %u: %s", tag, (u_int)pw->pw_gid,
			    strerror(errno));
			_exit(1);
		}
		if (setresuid(pw->pw_uid, pw->pw_uid, pw->pw_uid) == -1) {
			error("%s: setresuid %u: %s", tag, (u_int)pw->pw_uid,
			    strerror(errno));
			_exit(1);
		}
		/* stdin is pointed to /dev/null at this point */
		if ((flags & SSH_SUBPROCESS_STDOUT_DISCARD) != 0 &&
		    dup2(STDIN_FILENO, STDERR_FILENO) == -1) {
			error("%s: dup2: %s", tag, strerror(errno));
			_exit(1);
		}
		if (env != NULL)
			execve(av[0], av, env);
		else
			execv(av[0], av);
		error("%s %s \\"%s\\": %s", tag, env == NULL ? "execv" : "execve",
		    command, strerror(errno));
		_exit(127);
	default: /* parent */
		break;
	}
""", """	/* OSSys: posix_spawn, with the same environment, descriptors and signals. */
	(void)devnull;
	(void)fd;
	(void)i;
	if ((flags & SSH_SUBPROCESS_PRESERVE_ENV) == 0) {
		nenv = 5;
		env = xcalloc(sizeof(*env), nenv);
		child_set_env(&env, &nenv, "PATH", _PATH_STDPATH);
		child_set_env(&env, &nenv, "USER", pw->pw_name);
		child_set_env(&env, &nenv, "LOGNAME", pw->pw_name);
		child_set_env(&env, &nenv, "HOME", pw->pw_dir);
		if ((cp = getenv("LANG")) != NULL)
			child_set_env(&env, &nenv, "LANG", cp);
	}
	{
		int fds[3] = { OSSYS_DEVNULL, -1, -1 }, closes[3] = { p[0], p[1], -1 };
		u_int k;

		if ((flags & SSH_SUBPROCESS_STDOUT_CAPTURE) != 0)
			fds[1] = p[1];
		else if ((flags & SSH_SUBPROCESS_STDOUT_DISCARD) != 0)
			fds[1] = fds[2] = OSSYS_DEVNULL;
		pid = ossys_spawn(av[0], av, env, 0, fds, closes, NULL, 1);
		for (k = 0; env != NULL && k < nenv; k++)
			free(env[k]);
		free(env);
		if (pid == -1) {
			error("%s posix_spawn \\"%s\\": %s", tag, command,
			    strerror(errno));
			close(p[0]);
			close(p[1]);
			return 0;
		}
	}
""")

# ---- 2. ssh-agent's socket in /tmp ----
sub("pathnames.h", """#define _PATH_SSH_AGENT_SOCKET_DIR	"user:" _PATH_SSH_USER_DIR "/agent\"""",
    """/* OSSys: in /tmp, as /home may be a Dropbox or a host folder, which hold no sockets. */
#define _PATH_SSH_AGENT_SOCKET_DIR	"shared:/tmp\"""")

# ---- 3. a key's mode, on a filing system that keeps none ----
sub("authfile.c", """	if ((st.st_uid == getuid()) && (st.st_mode & 077) != 0) {""",
    """	if ((st.st_uid == getuid()) && (st.st_mode & 077) != 0 &&
	    ossys_modes_kept(fd)) {""")
sub("authfile.c", '#include "authfile.h"\n', '#include "authfile.h"\n#include "misc.h"\n')

# ---- 4. known_hosts.old as a copy where there are no links ----
sub("hostfile.c", """		if (link(filename, back) == -1) {
			oerrno = errno;""", """		if (link(filename, back) == -1 && ossys_copy_file(filename, back) == -1) {
			oerrno = errno;""")
sub("hostfile.c", """int
hostfile_replace_entries(const char *filename,""", """/* OSSys: a copy of a file, for a filing system without links (CloudFS). 0, or -1 with errno set. */
static int
ossys_copy_file(const char *from, const char *to)
{
	char buf[8192];
	ssize_t n;
	int in, out, e;

	if ((in = open(from, O_RDONLY)) == -1)
		return -1;
	if ((out = open(to, O_WRONLY | O_CREAT | O_EXCL, 0600)) == -1) {
		e = errno;
		close(in);
		errno = e;
		return -1;
	}
	while ((n = read(in, buf, sizeof(buf))) > 0)
		if (write(out, buf, n) != n) {
			n = -1;
			break;
		}
	e = errno;
	close(in);
	if (close(out) == -1 && n == 0)
		n = -1, e = errno;
	if (n == -1) {
		unlink(to);
		errno = e;
		return -1;
	}
	return 0;
}

int
hostfile_replace_entries(const char *filename,""")

# ---- 5. the relay helper ----
sub("sshconnect.c", """		error("ssh: connect to host %s port %s: %s",
		    host, strport, errno == 0 ? "failure" : strerror(errno));
		return -1;""", """		error("ssh: connect to host %s port %s: %s",
		    host, strport, errno == 0 ? "failure" : strerror(errno));
		if (errno == ENETUNREACH || errno == ENETDOWN)
			error("OSSys: this connection needs the ossys-netd helper running on "
			    "your computer (see Configure > Network, or run netstatus).");
		return -1;""")

# ---- 6. one program ----
sub("sftp.c", "int showprogress = 1;\n", "extern int showprogress; /* OSSys: scp's (one program) */\n")
sub("sftp.c", "volatile sig_atomic_t interrupted = 0;\n", "extern volatile sig_atomic_t interrupted; /* OSSys: scp's */\n")
