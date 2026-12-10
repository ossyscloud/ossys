"""The OSSys Python shell: a Python prompt that also runs commands.

    >>> x = 6 * 7              Python, as at any Python prompt
    >>> print(x)
    42
    >>> ls -l /bin             a program found on PATH is run as a shell command (by bash)
    >>> *modules               a line starting with * is a module *command, as in the Supervisor
    >>> !echo $HOME            a line starting with ! is always a shell command
    >>> cd /tmp                cd changes this shell's directory

A line is taken as Python unless its first word names a program on PATH and is not a name
defined in the session. `ossys` is already imported.
"""

import builtins
import codeop
import keyword
import os
import shutil
import subprocess
import sys
import traceback

import ossys

BANNER = "OSSys Python shell (Python %d.%d). *command, !shell command, or Python. exit to leave."


def is_shell_command(line, namespace):
    """Whether a line should go to the shell rather than to Python."""
    word = line.split()[0]
    if keyword.iskeyword(word) or word in namespace or hasattr(builtins, word):
        return False
    # Anything that is not a plain program name (x=1, f(), a.b) is Python.
    if not all(c.isalnum() or c in "-_./+" for c in word):
        return False
    return shutil.which(word) is not None


def run_star_command(line):
    """Runs a module *command, with its output going to this shell's output."""
    sys.stdout.flush()
    modules = ossys.lookup("ossys:kernel/modules@0.2")
    try:
        return modules.run_command(line, ossys.handle_of(sys.stdout))
    except ossys.Error as e:
        if e.code == "not-found":
            print(f"No such command: {line.lstrip('*').split()[0] if line.strip('* ') else ''}")
            return 1
        if e.code == "denied":
            # A trusted command (grant, svload, rmload, ...): only the Supervisor's prompt may run it.
            print(f"*{line.lstrip('* ').split()[0]} may only be used at the Supervisor's prompt (type supervisor, or press F12)")
            return 1
        raise
    finally:
        modules.close()


def run_shell(line):
    sys.stdout.flush()
    return subprocess.run(["/bin/bash", "-c", line]).returncode


def main():
    namespace = {"__name__": "__main__", "ossys": ossys}
    compiler = codeop.CommandCompiler()
    interactive = sys.stdin.isatty()
    if interactive:
        print(BANNER % sys.version_info[:2])
    pending = []
    while True:
        try:
            line = input(("... " if pending else ">>> ") if interactive else "")
        except EOFError:
            if interactive:
                print()
            return 0
        except KeyboardInterrupt:
            print("\nKeyboardInterrupt")
            pending = []
            continue
        try:
            if not pending:
                stripped = line.strip()
                if not stripped:
                    continue
                if stripped in ("exit", "quit"):
                    return 0
                if stripped.startswith("*"):
                    run_star_command(stripped)
                    continue
                if stripped.startswith("!"):
                    run_shell(stripped[1:])
                    continue
                if stripped == "cd" or stripped.startswith("cd "):
                    os.chdir(os.path.expanduser(stripped[2:].strip() or "~"))
                    continue
                if is_shell_command(stripped, namespace):
                    run_shell(stripped)
                    continue
            pending.append(line)
            source = "\n".join(pending)
            code = compiler(source, "<pysh>", "single")
            if code is None:
                continue  # an unfinished block: ask for more
            pending = []
            exec(code, namespace)
        except SystemExit as e:
            return e.code if isinstance(e.code, int) else 0
        except KeyboardInterrupt:
            pending = []
            print("\nKeyboardInterrupt")
        except BaseException:
            pending = []
            # Leave this shell's own frames out of the traceback.
            kind, value, tb = sys.exc_info()
            traceback.print_exception(kind, value, tb.tb_next if tb else None)


if __name__ == "__main__":
    raise SystemExit(main())
