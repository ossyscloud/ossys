"""venv where no link can be made (a /home kept in a Dropbox or a host folder): /bin/python's patch alone, as the
standard library it changes is /bin/python's (python-sci shares it), so the scientific Python's recipe need not
build again for it. Run in the source directory:

    python3 -I toolchains/ports/python/venv.py

venv links bin/python to the interpreter, and copies it where a link fails: 30 MB, four times over (python,
python3, python3.14, and 3.14's joke name), each to be saved to the Dropbox. Here a launcher of a few bytes takes
the copy's place instead: /bin/sh runs it, and it tells Python by __PYVENV_LAUNCHER__ (which every platform's
getpath reads, and clears) where it was started from, so Python finds the environment's pyvenv.cfg as through a
link. `--copies` still copies.
"""


def patch(path, old, new):
    with open(path) as f:
        s = f.read()
    assert s.count(old) == 1, (path, old)
    with open(path, "w") as f:
        f.write(s.replace(old, new))


patch("Lib/venv/__init__.py", """            except Exception:   # may need to use a more specific exception
                logger.warning('Unable to symlink %r to %r', src, dst)
                force_copy = True
        if force_copy:
            shutil.copyfile(src, dst)
""", """            except Exception:   # may need to use a more specific exception
                # OSSys: no link here (a Dropbox, a host folder): a launcher, not a copy of the interpreter.
                self._launcher(dst)
                return
        if force_copy:
            shutil.copyfile(src, dst)

    def _launcher(self, dst):
        \"\"\"
        OSSys: where links cannot be made, a script that runs the base interpreter, telling it by
        __PYVENV_LAUNCHER__ where it was started from (so it finds this environment's pyvenv.cfg).
        \"\"\"
        import shlex
        base = os.path.realpath(sys._base_executable)
        with open(dst, 'w', encoding='utf-8') as f:
            f.write('#!/bin/sh\\n'
                    '# The environment\\'s Python (venv: no link could be made here).\\n'
                    'case $0 in /*) __PYVENV_LAUNCHER__=$0 ;; *) __PYVENV_LAUNCHER__=$PWD/$0 ;; esac\\n'
                    f'export __PYVENV_LAUNCHER__; exec {shlex.quote(base)} "$@"\\n')
""")
