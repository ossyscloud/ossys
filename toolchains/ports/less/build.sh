#!/usr/bin/env bash
# less 710, installed as /usr/bin/less (with lessecho beside it). Licence: GPL-3.0-or-later
# or the Less Licence (a BSD-style one), the user's choice: a separate program, shipped as it is with
# both texts in /usr/share/doc/less; nothing of it is in OSSys's own code. Terminal handling is the
# ncurses port's library (its termcap calls), with the xterm descriptions compiled in.
#
# One patch, made in place to less.h and os.c below (under less's licence, as a change to less), to how a
# signal reaches a waiting read. less's handlers (Ctrl-C, a window resize,
# Ctrl-Z) longjmp out of a read in progress, and a signal handler cannot longjmp here (the saved
# stack cannot cross the personality). Instead the handlers are installed without SA_RESTART
# (less used signal(), which restarts), so the read returns EINTR after the handler has run, and
# iread then returns what the jump would have: READ_AGAIN for a resize, READ_INTR for Ctrl-C. intio
# no longer jumps. With that, nothing longjmps and nothing forks (the shell escapes are system()
# and LESSOPEN is popen(), which the kernel starts), so it is built without Asyncify.
#
# Its waits can be frozen for a suspended session: the program is linked keeping its function
# names (less-710/less), and packages/cli/src/freeze-build.ts makes the installed one of it with the wait-path list
# less.freeze beside this file (Asyncify on those functions only). The list is recorded again with
# packages/cli/src/freeze-list.ts on less-710/less, as its header says; that needs no rebuild of the port.
source "$(dirname "$0")/../lib.sh"
here="$(port less)"
finish() { node "$repo/packages/cli/src/freeze-build.ts" "$ports/less-710/less" "$here/less.freeze" "$out/usr/bin/less"; }
up_to_date less "$(port ncurses)/build.sh" && [ -x "$out/usr/bin/less" ] && [ -f "$ports/less-710/less" ] && { finish; exit 0; }
[ -f "$ports/dev/lib/libncursesw.a" ] || { echo "port: less needs the ncurses port built first" >&2; exit 1; }

src="$(fetch https://www.greenwoodsoftware.com/less/less-710.tar.gz d1008fb78dcae1323ddab664bcb352a61f022b1b131bd8018548e021d975ec7a)"
cd "$src"
chmod -R u+w .
python3 -I - <<'PATCH'
def edit(path, old, new):
    s = open(path).read()
    assert s.count(old) == 1, (path, old)
    open(path, "w").write(s.replace(old, new))
edit("less.h", "#define LSIGNAL(sig,func)       signal(sig,func)",
"""#include <signal.h>
/* OSSys: no SA_RESTART, so that a read waiting for a key returns EINTR once the handler has run. */
static inline void (*ossys_lsignal(int sig, void (*func)(int)))(int)
{
	struct sigaction sa, old;
	sa.sa_handler = func;
	sigemptyset(&sa.sa_mask);
	sa.sa_flags = 0;
	return sigaction(sig, &sa, &old) < 0 ? SIG_ERR : old.sa_handler;
}
#define LSIGNAL(sig,func)       ossys_lsignal(sig,func)""")
edit("os.c", """	if (opening)
	{
		LONG_JUMP(open_label, 1);
	}
	if (reading)
	{
		LONG_JUMP(read_label, 1);
	}""", """	/* OSSys: no jump out of a signal handler; iread sees EINTR instead. */""")
edit("os.c", """#ifdef EINTR
		if (errno == EINTR)
			goto start;""", """#ifdef EINTR
		if (errno == EINTR && sigs != 0)
		{
#if !MSDOS_COMPILER
			if (fd != tty && !ABORT_SIGS())
				return (READ_AGAIN);
#endif
			return (READ_INTR);
		}
		if (errno == EINTR)
			goto start;""")
PATCH

export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --sysconfdir=/etc --with-regex=posix \
  --with-editor=vi CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib" LIBS="-lncursesw"
quietly build.log make -j"$(nproc)" less lessecho
install -D -m 755 lessecho "$out/usr/bin/lessecho"
mkdir -p "$out/usr/bin"
finish
install -D -m 644 COPYING "$out/usr/share/doc/less/COPYING"
install -D -m 644 LICENSE "$out/usr/share/doc/less/LICENSE"
mark_built less
echo "port: less 710: $(( $(stat -c %s "$out/usr/bin/less") / 1024 )) KiB"
