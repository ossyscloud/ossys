"""ossys.pyodide: installs Pyodide's prebuilt packages for the scientific Python, /bin/python-sci.

    sci-install numpy pandas matplotlib     (or: python-sci -m ossys.pyodide numpy ...)
    sci-install --list                      what is installed
    sci-install --available [text]          what the index has
    sci-install --clear-cache               forget the downloads the browser keeps

Pyodide (pyodide.org) builds the scientific stack for WebAssembly: numpy, scipy, pandas,
matplotlib, scikit-learn and some three hundred more. /bin/python-sci loads those builds as
they are. This reads Pyodide's index
(pyodide-lock.json), works out what a package needs, fetches each wheel, checks it against the
index's SHA-256 and unpacks it into python-sci's own site-packages, by default the user's:
~/.local/lib/python3.14-sci/site-packages. /bin/python never looks there, nor loads what is
built for python-sci.

The index is Pyodide's release on the jsDelivr CDN, which lets any page fetch from it, so the
browser makes the requests (ossys.net): no relay helper is needed. --index (or PYODIDE_INDEX)
names another: a URL, or a directory holding pyodide-lock.json and the files it names.

/home is not kept when the page is reloaded, so neither is what is installed
there: install again in a new session. The browser keeps what was downloaded (the Net module's
store, up to 1 GiB, the longest unused dropped first; each wheel checked against the index's
SHA-256 whenever it is used), so installing again is local. These are public downloads, not the
user's files.

Installing matplotlib makes desktop windows its default backend (module://ossys.mpl, see
ossys.mpl): plt.show() opens each figure in a window of its own.
"""

import hashlib
import io
import json
import os
import re
import site
import sys
import zipfile

__all__ = ["DEFAULT_INDEX", "Index", "clear_cache", "install", "installed", "main"]

#: Pyodide's release whose packages match this Python (3.14, Emscripten 5.0.3, ABI 2026_0).
DEFAULT_INDEX = "https://cdn.jsdelivr.net/pyodide/v314.0.2/full/"
#: The platform python-sci's extension modules are built for (its SOABI's last part).
PLATFORM = "wasm32-emscripten"
RECORD = ".sci-installed.json"


def _norm(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def _read(where, name, sha256=None):
    """The bytes of `name` in the index `where` (a URL or a directory), and whether they came from
    what the browser kept. From a URL, the Net module
    is asked to keep the response (and answers from what it kept): checked against `sha256`, or,
    with none, as something that never changes at that URL (a pinned release's index)."""
    if re.match(r"^https?://", where):
        from ossys import net
        keep = f"sha256={sha256}" if sha256 else "immutable"
        with net.urlopen(where.rstrip("/") + "/" + name, headers={"ossys-keep": keep}) as r:
            return r.read(), r.getheader("ossys-kept") == "yes"
    with open(os.path.join(where, name), "rb") as f:
        return f.read(), False


class Index:
    """Pyodide's index of packages (pyodide-lock.json)."""

    def __init__(self, where=None):
        self.where = where or os.environ.get("PYODIDE_INDEX") or DEFAULT_INDEX
        lock = json.loads(_read(self.where, "pyodide-lock.json")[0])
        self.info = lock.get("info", {})
        self.packages = {_norm(k): v for k, v in lock["packages"].items()}
        # (A package may be asked for by what it is imported as: sklearn is scikit-learn.)
        self.imports = {}
        for k, v in self.packages.items():
            for imp in v.get("imports", []):
                self.imports.setdefault(_norm(imp), k)
        want = self.info.get("python", "")
        mine = getattr(sys.implementation, "_multiarch", "") == PLATFORM
        if mine and want and tuple(int(x) for x in want.split(".")[:2]) != sys.version_info[:2]:
            print(f"sci-install: warning: the index is for Python {want}, this is {sys.version.split()[0]}", file=sys.stderr)

    def find(self, name):
        n = _norm(name)
        if n in self.packages:
            return n
        if n in self.imports:
            return self.imports[n]
        raise LookupError(f"no package {name!r} in the index")

    def closure(self, names):
        """The packages `names` need, each after what it needs."""
        order, seen = [], set()

        def visit(n, path):
            if n in seen:
                return
            if n in path:
                raise ValueError("packages need each other: " + " -> ".join(path + [n]))
            for d in self.packages[n].get("depends", []):
                visit(self.find(d), path + [n])
            seen.add(n)
            order.append(n)

        for name in names:
            visit(self.find(name), [])
        return order


def default_target():
    return site.getusersitepackages()


def installed(target=None):
    """What has been installed into `target`: {name: version}."""
    try:
        with open(os.path.join(target or default_target(), RECORD)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _unpack(data, target, shared):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        # (zipfile takes leading slashes and ".." out of names, so nothing lands outside the target.)
        names = z.namelist()
        dest = os.path.join(target, ".libs") if shared else target
        z.extractall(dest)
    return names


#: matplotlib's backend for desktop windows (ossys/mpl.py), made the default by install().
MPL_BACKEND = "module://ossys.mpl"


def _show_in_windows(target):
    """Makes figures open in desktop windows by default: the backend line of matplotlib's own
    matplotlibrc, which a user's ~/.config/matplotlib/matplotlibrc, MPLBACKEND or
    matplotlib.use() still overrides."""
    rc = os.path.join(target, "matplotlib", "mpl-data", "matplotlibrc")
    try:
        with open(rc) as f:
            lines = f.read().splitlines(keepends=True)
    except OSError:
        return
    # (In place of the commented line: matplotlib reads this file's commented lines as its defaults too.)
    line = f"backend: {MPL_BACKEND}\n"
    lines = [line if ln.startswith(("#backend:", "backend:")) else ln for ln in lines]
    if line not in lines:
        lines.append(line)
    with open(rc, "w") as f:
        f.writelines(lines)


def install(names, target=None, index=None, deps=True, force=False, out=sys.stdout):
    """Installs packages and what they need; returns the names of those installed."""
    if getattr(sys.implementation, "_multiarch", "") != PLATFORM:
        raise RuntimeError("these packages are built for /bin/python-sci (run it with python-sci)")
    target = target or default_target()
    os.makedirs(target, exist_ok=True)
    idx = index if isinstance(index, Index) else Index(index)
    todo = idx.closure(names) if deps else [idx.find(n) for n in names]
    have = installed(target)
    done = []
    for n in todo:
        p = idx.packages[n]
        if not force and have.get(n) == p["version"]:
            continue
        print(f"  {p['name']} {p['version']} ...", end="", flush=True, file=out)
        data, kept = _read(idx.where, p["file_name"], p.get("sha256"))
        digest = hashlib.sha256(data).hexdigest()
        if p.get("sha256") and digest != p["sha256"]:
            raise ValueError(f"{p['file_name']}: the download does not match the index (sha256 {digest})")
        _unpack(data, target, p.get("package_type") == "shared_library")
        if n == "matplotlib":
            _show_in_windows(target)
        print(f" {len(data) // 1024} KiB{' (kept)' if kept else ''}", file=out)
        have[n] = p["version"]
        with open(os.path.join(target, RECORD), "w") as f:
            json.dump(have, f, indent=1, sort_keys=True)
        done.append(n)
    return done


def clear_cache():
    """Forgets every download the browser keeps for Net; how many there were."""
    from ossys import net
    with net.http_request("GET", DEFAULT_INDEX, headers={"ossys-keep": "clear"}) as r:
        return int(r.read() or b"0")


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(prog="sci-install", description="Install Pyodide's packages for /bin/python-sci.")
    ap.add_argument("names", nargs="*", help="packages (by name, or by what they are imported as)")
    ap.add_argument("--index", help=f"where Pyodide's packages are (default {DEFAULT_INDEX}, or $PYODIDE_INDEX)")
    ap.add_argument("--target", help="where to install (default: python-sci's user site-packages)")
    ap.add_argument("--no-deps", action="store_true", help="only the packages named")
    ap.add_argument("--force", action="store_true", help="install again what is installed already")
    ap.add_argument("--list", action="store_true", help="list what is installed")
    ap.add_argument("--clear-cache", action="store_true", help="forget the downloads the browser keeps")
    ap.add_argument("--available", nargs="?", const="", metavar="TEXT", help="list what the index has (containing TEXT)")
    a = ap.parse_args(argv)
    try:
        if a.clear_cache:
            print(f"sci-install: {clear_cache()} kept downloads forgotten")
            return 0
        if a.list:
            for n, v in sorted(installed(a.target).items()):
                print(n, v)
            return 0
        if a.available is not None:
            idx = Index(a.index)
            for n, p in sorted(idx.packages.items()):
                if a.available.lower() in n:
                    print(p["name"], p["version"])
            return 0
        if not a.names:
            ap.print_usage()
            return 2
        done = install(a.names, a.target, a.index, deps=not a.no_deps, force=a.force)
        print(f"sci-install: {len(done)} installed" if done else "sci-install: nothing to do (installed already)")
        return 0
    except (LookupError, ValueError, RuntimeError, OSError) as e:
        print(f"sci-install: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
