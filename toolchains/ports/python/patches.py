"""The patches CPython 3.14.10's source is given for OSSys, shared by both Python recipes
(toolchains/ports/python, toolchains/ports/python-sci). Run in the source directory:

    python3 -I toolchains/ports/python/patches.py
"""


def patch(path, old, new):
    with open(path) as f:
        s = f.read()
    assert s.count(old) == 1, (path, old)
    with open(path, "w") as f:
        f.write(s.replace(old, new))


# One to a message only (as curl's recipe does): with no relay the Net module refuses a TLS hello
# (anything but an HTTP request) on a stream with "not supported" (EOPNOTSUPP). Say what is needed.
patch("Lib/ssl.py", """            self._sslobj.do_handshake()
        finally:
            self.settimeout(timeout)
""", """            self._sslobj.do_handshake()
        except OSError as e:
            import errno
            if type(e) is OSError and e.errno == errno.EOPNOTSUPP:
                raise OSError(e.errno, f"{e.strerror} (OSSys: this connection needs the ossys-netd helper;"
                              " see Configure > Network, or run netstatus)") from None
            raise
        finally:
            self.settimeout(timeout)
""")

# And one to the os module, so that os.pidfd_open is built: it is compiled only where __NR_pidfd_open
# is defined, and posixmodule.c includes <sys/syscall.h> only for the getrandom system call, which
# configure does not find here (it wants <linux/random.h>; the C library's getrandom() is used).
patch("Modules/posixmodule.c", "#ifdef HAVE_GETRANDOM_SYSCALL\n#  include <sys/syscall.h>        // syscall()\n#endif\n",
      "#if defined(HAVE_GETRANDOM_SYSCALL) || defined(__ossys__)\n#  include <sys/syscall.h>        // syscall(), and __NR_pidfd_open\n#endif\n")

# multiprocessing's Value, Array, RawValue and RawArray: the
# standard library keeps them in memory mapped into every process, which OSSys cannot give (each process is its own
# WebAssembly instance). They live in regions of the buffer the system shares instead, in the ossys package.
with open("Lib/multiprocessing/sharedctypes.py", "w") as f:
    f.write('''#
# multiprocessing/sharedctypes.py, as OSSys has it: shared objects kept in regions of the buffer
# the system shares, not in mapped memory.
#

from ossys.sharedctypes import *  # noqa: F401,F403
from ossys.sharedctypes import (__all__, typecode_to_type, Synchronized, SynchronizedArray,  # noqa: F401
                                SynchronizedBase, SynchronizedString)
''')
