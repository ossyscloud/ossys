// CPython and the `ossys` Python package, running on the whole stack in Node.
import { beforeAll, describe, expect, it } from "vitest";
import { DROPBOX, FsOpenFlags, surfaceOf, type Client, type FsFileswitch } from "@ossys/abi";
import type { DisplayEvent, RawInputKind } from "@ossys/kernel";
import { CloudDir, CloudTree } from "../../modules/src/cloudfs.ts";
import { FakeDropbox } from "../../modules/test/fake-dropbox.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!pythonBuilt) throw new Error("Python is not built. Run: pnpm image");

let s: Stack;

beforeAll(async () => {
  const files: Record<string, URL> = {
    "bin/hello": new URL("../../../.cache/programs/posix/hello.wasm", import.meta.url),
    "bin/pysh": new URL("../../image/root/bin/pysh", import.meta.url),
    "bin/bash": new URL("bin/bash", out),
    "bin/sh": new URL("bin/sh", out),
    "bin/uname": new URL("bin/coreutils", out),
    "bin/cp": new URL("bin/coreutils", out),
    "bin/ask": new URL("../../image/root/bin/ask", import.meta.url),
    "usr/bin/llama-completion": new URL("usr/bin/llama-completion", out),
  };
  s = await bootStack(pythonFiles(files));
  // A confined personality, for programs beginning "\x7fTST" (read at the first question, so written before any).
  await s.root.createDirAtAsync("usr/lib/personalities", 0o755);
  const f = await s.root.openAtAsync("usr/lib/personalities/tst.json", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(JSON.stringify({
    name: "tst", title: "Test programs", version: "0.1.0", kind: "confined", launch: ["/bin/bash", "-c", "echo emulated \"$0\" \"$@\""], recognise: [{ magic: "7f545354" }],
  })));
  await f.value.dropAsync();
}, 120_000);

let mounter: FsFileswitch | null = null;
/** /home as CloudFS would mount it, on the Dropbox's state as it stands (a fresh tree: a page loaded again); gives what unmounts it. */
async function cloudHome(dropbox: FakeDropbox, name: string): Promise<() => Promise<void>> {
  if (!mounter) {
    let client!: Client;
    await s.kernel.install({
      manifest: { title: "Mounter", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    mounter = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
  }
  const fsw = mounter;
  const endpoints = { ...DROPBOX, api: "https://api.test", content: "https://content.test" };
  const tree: CloudTree = new CloudTree({
    fetch: dropbox.fetch, cache: null, log: () => {},
    post: (m) => { if (m.op === "token-please") queueMicrotask(() => tree.receive({ op: "token", token: "good-token", account: "dbid:fake", name: "Ann", endpoints })); },
  });
  expect((await fsw.registerAsync(name, new CloudDir(tree, tree.root) as never)).ok).toBe(true);
  expect((await fsw.mountAsync("/home", name, false)).ok).toBe(true);
  return async () => { await tree.flush(); tree.close(); await fsw.unmountAsync("/home"); await fsw.unregisterAsync(name); };
}

/** Runs a Python script from the Supervisor and returns what it printed. */
async function python(script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", 60_000);
}

describe("CPython on the POSIX personality", () => {
  it("runs code given on the command line", async () => {
    expect(await s.run(`/bin/python -c "print(6 * 7)"`, 60_000)).toBe("42\n");
  }, 60_000);

  it("has a working standard library and file system", async () => {
    expect(await python(`
import json, math, os, re, sys
print(sys.version_info[:2], sys.platform)
print(json.dumps({"pi": round(math.pi, 3), "words": re.findall("[a-z]+", "ab12cd")}))
with open("/tmp/note.txt", "w") as f:
    f.write("written by python\\n")
print(open("/tmp/note.txt").read().strip(), sorted(os.listdir("/tmp")))
print(os.getcwd(), os.environ["HOME"], os.path.exists("/bin/python"))
`)).toBe(`(3, 14) linux\n{"pi": 3.142, "words": ["ab", "cd"]}\nwritten by python ['note.txt', 'script.py']\n/ /home True\n`);
  }, 60_000);

  it("reports an exception with a traceback and a failing exit status", async () => {
    // (On a terminal, Python 3.13 and later colour a traceback.)
    const shown = (await python(`def f():\n    raise ValueError("deliberate")\nf()`)).replace(new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g"), "");
    expect(shown).toMatch(/Traceback \(most recent call last\):\n {2}File "\/tmp\/script\.py", line 3, in <module>\n {4}f\(\)\n {4}~\^\^\n/);
    expect(shown).toMatch(/ValueError: deliberate\nReturn code 1\n$/);
  }, 60_000);

  it("runs other programs with subprocess", async () => {
    expect(await python(`
import subprocess
r = subprocess.run(["/bin/hello", "from", "python"], capture_output=True, text=True)
print(r.returncode, repr(r.stdout))
`)).toBe(`0 'Hello from OSSys!\\n  arg 1: from\\n  arg 2: python\\n'\n`);
  }, 60_000);

  it("runs commands through the shell: os.system, os.popen, shell=True and os.posix_spawn", async () => {
    // os.system and os.popen stand on libc's system() and posix_spawn; subprocess forks itself.
    expect(await python(`
import os, subprocess
print(os.system("true"), os.system("exit 3") >> 8)
print(repr(os.popen("echo one; echo two").read()))
print(repr(subprocess.run("echo $((6 * 7))", shell=True, capture_output=True, text=True).stdout))
pid = os.posix_spawn("/bin/sh", ["sh", "-c", "exit 5"], os.environ)
print(os.waitpid(pid, 0)[1] >> 8)
# posix_spawn is the kernel's, from this program with its threads and libraries: file actions and a pipe.
r, w = os.pipe()
pid = os.posix_spawn("/bin/sh", ["sh", "-c", "echo through a pipe"], os.environ, file_actions=[(os.POSIX_SPAWN_DUP2, w, 1), (os.POSIX_SPAWN_CLOSE, r)])
os.close(w)
print(repr(os.read(r, 100)), os.waitpid(pid, 0)[1], repr(os.read(r, 100)))
print(repr(subprocess.run(["/bin/sh", "-c", "read line; echo got: $line"], input="fed by a pipe\\n", capture_output=True, text=True).stdout))
subprocess._USE_POSIX_SPAWN = True
print(repr(subprocess.run(["/bin/sh", "-c", "echo by posix_spawn"], stdout=subprocess.PIPE, close_fds=False, text=True).stdout))
try:
    os.posix_spawn("/bin/no-such-program", ["x"], os.environ)
except FileNotFoundError as e:
    print("ENOENT from posix_spawn itself")
`)).toBe("0 3\n'one\\ntwo\\n'\n'42\\n'\n5\nb'through a pipe\\n' 0 b''\n'got: fed by a pipe\\n'\n'by posix_spawn\\n'\nENOENT from posix_spawn itself\n");
  }, 60_000);

  it("os.access reads the mode bits, and os.set_blocking makes a pipe fail at once", async () => {
    expect(await python(`
import os, resource
print(os.access("/bin/python", os.X_OK), os.access("/tmp/script.py", os.X_OK), os.access("/tmp/script.py", os.R_OK | os.W_OK))
r, w = os.pipe()
os.set_blocking(r, False)
try:
    os.read(r, 1)
except BlockingIOError:
    print("EAGAIN")
print(resource.getrlimit(resource.RLIMIT_NOFILE))
`)).toBe("True False True\nEAGAIN\n(1024, 4096)\n");
  }, 60_000);

  it("locks files between processes (fcntl.lockf, fcntl.flock) and maps them (mmap)", async () => {
    expect(await python(`
import errno, fcntl, mmap, os, time
fd = os.open("/tmp/locked", os.O_RDWR | os.O_CREAT, 0o644); os.write(fd, b"0123456789")
fcntl.lockf(fd, fcntl.LOCK_EX, 4, 2); fcntl.flock(fd, fcntl.LOCK_SH)
r, w = os.pipe()
pid = os.fork()
if pid == 0:
    f2 = os.open("/tmp/locked", os.O_RDWR)
    try: fcntl.lockf(f2, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 3); os._exit(1)
    except OSError as e: kept_out = e.errno in (errno.EAGAIN, errno.EACCES)
    try: fcntl.flock(f2, fcntl.LOCK_EX | fcntl.LOCK_NB); os._exit(2)
    except BlockingIOError: fcntl.flock(f2, fcntl.LOCK_SH)
    fcntl.lockf(f2, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 8)
    os.write(w, b"w"); t = time.monotonic(); fcntl.lockf(f2, fcntl.LOCK_EX, 1, 3)
    os._exit(10 + kept_out + 2 * (time.monotonic() - t > 0.1))
os.read(r, 1); time.sleep(0.3); fcntl.lockf(fd, fcntl.LOCK_UN, 4, 2)
print(os.waitpid(pid, 0)[1] >> 8)
with open("/tmp/m", "wb") as f: f.write(b"hello world")
with open("/tmp/m", "r+b") as f:
    m = mmap.mmap(f.fileno(), 0)
    print(m[:5], m.find(b"world"), len(m)); m[0:5] = b"HELLO"; m.flush(); m.close()
print(open("/tmp/m", "rb").read())
a = mmap.mmap(-1, 4096, flags=mmap.MAP_PRIVATE); a[:2] = b"ok"; print(a[:2])
try: mmap.mmap(-1, 4096)
except OSError as e: print("shared anonymous memory:", errno.errorcode[e.errno])
`)).toBe("13\nb'hello' 6 11\nb'HELLO world'\nb'ok'\nshared anonymous memory: ENODEV\n");
  }, 60_000);

  it("runs asyncio on epoll: socket.socketpair, a timer, a pipe, a subprocess (by its pidfd) and a Unix-domain server", async () => {
    // (The subprocess is watched through a pidfd: os.pidfd_open exists, so asyncio uses its PidfdChildWatcher.)
    expect(await python(`
import asyncio, os, selectors, socket, warnings
from asyncio import unix_events
warnings.simplefilter("error", DeprecationWarning)
asyncio.run(asyncio.sleep(0))
print(unix_events.can_use_pidfd(), type(selectors.DefaultSelector()).__name__)
a, b = socket.socketpair()
a.sendall(b"pair"); print(b.recv(10), a.family == socket.AF_UNIX)
async def handle(r, w):
    w.write(b"got " + await r.readline()); await w.drain(); w.close()
async def main():
    loop = asyncio.get_running_loop()
    r, w = os.pipe()
    got = loop.create_future()
    loop.add_reader(r, lambda: got.set_result(os.read(r, 10)))
    loop.call_later(0.02, os.write, w, b"later")
    p = await asyncio.create_subprocess_exec("/bin/sh", "-c", "echo child", stdout=asyncio.subprocess.PIPE)
    server = await asyncio.start_unix_server(handle, "/tmp/py.sock")
    cr, cw = await asyncio.open_unix_connection("/tmp/py.sock")
    cw.write(b"hello\\n"); await cw.drain()
    answer = await cr.read()
    server.close(); await server.wait_closed()
    return await asyncio.wait_for(got, 5), await p.stdout.read(), await p.wait(), answer, cw.get_extra_info("peername")
print(asyncio.run(main()))
# (A closed server's socket file is gone, as asyncio removes it.)
c = socket.socket(socket.AF_UNIX); c.connect("/tmp/py.sock")
`)).toMatch(/^True EpollSelector\nb'pair' True\n\(b'later', b'child\\n', 0, b'got hello\\n', '\/tmp\/py.sock'\)\n.*FileNotFoundError/s);
  }, 60_000);

  it("runs programs in a pseudo-terminal: pty.spawn, and bash driven through os.forkpty", async () => {
    expect(await python(`
import fcntl, os, pty, select, struct, termios
pty.spawn(["/bin/python", "-c", "import os; print(os.ttyname(0), os.get_terminal_size(), os.getsid(0) == os.getpid())"])
pid, m = os.forkpty()
if pid == 0:
    os.execv("/bin/bash", ["bash", "-i"])
fcntl.ioctl(m, termios.TIOCSWINSZ, struct.pack("4H", 30, 100, 0, 0))
os.write(m, b"echo $((6*7)); echo $LINES $COLUMNS; exit\\r")
out = b""
while True:
    select.select([m], [], [], 10)
    try:
        data = os.read(m, 4096)
    except OSError:
        break
    out += data
print(b"42" in out, b"30 100" in out, os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`)).toMatch(/^\/dev\/pts\/0 os\.terminal_size\(columns=0, lines=0\) True\r?\nTrue True 0\n$/);
  }, 60_000);

  it("has threads, and multiprocessing's locks, queues and pools with fork and forkserver", async () => {
    expect(await python(`
import multiprocessing as mp, os, queue, signal, threading, time
from concurrent.futures import ThreadPoolExecutor
def child(lock, sem, ev, q):
    with lock: sem.release(); ev.set(); q.put("from the child")
def square(x): return x * x
def add(i, lock, n, local):
    local.v = i
    for _ in range(500):
        with lock: n[0] += 1
    return local.v
def produce(cond, items):
    for i in range(3):
        with cond: items.append(i); cond.notify()
if __name__ == "__main__":
    print("threads at start", threading.active_count())
    lock, n, local = threading.Lock(), [0], threading.local()
    with ThreadPoolExecutor(4) as ex: print(sorted(ex.map(lambda i: add(i, lock, n, local), range(4))), n[0])
    cond, items = threading.Condition(), []
    threading.Thread(target=produce, args=(cond, items)).start()
    with cond: cond.wait_for(lambda: len(items) == 3, timeout=10)
    q = queue.Queue(); threading.Thread(target=q.put, args=("queued",)).start()
    print(items, q.get(timeout=10))
    # A signal for the process reaches the main thread, even when it waits on a lock (Ctrl-C during join).
    sleeper = threading.Thread(target=time.sleep, args=(60,), daemon=True); sleeper.start()
    threading.Thread(target=lambda: (time.sleep(0.2), os.kill(os.getpid(), signal.SIGINT))).start()
    t0 = time.monotonic()
    try: sleeper.join()
    except KeyboardInterrupt: print("interrupted in", threading.current_thread().name, time.monotonic() - t0 < 5)
    for method in ["fork", "forkserver"]:
        ctx = mp.get_context(method)
        lock, sem, ev, q, rl = ctx.Lock(), ctx.Semaphore(0), ctx.Event(), ctx.Queue(), ctx.RLock()
        with rl:
            with rl: pass
        p = ctx.Process(target=child, args=(lock, sem, ev, q)); p.start()
        print(method, sem.acquire(timeout=30), ev.wait(30), q.get(timeout=30), sem.get_value(), end=" ")
        p.join()
        with ctx.Pool(2) as pool: print(p.exitcode, pool.map(square, range(4)))
    threading.Thread(target=time.sleep, args=(100,), daemon=True).start()
`)).toBe("threads at start 1\n[0, 1, 2, 3] 2000\n[0, 1, 2] queued\ninterrupted in MainThread True\n"
      + "fork True True from the child 0 0 [0, 1, 4, 9]\nforkserver True True from the child 0 0 [0, 1, 4, 9]\n");
  }, 120_000);

  it("has multiprocessing's Value and Array, in regions of the buffer the system shares", async () => {
    expect(await python(`
import multiprocessing as mp, pickle
from ossys.shared import Region
def bump(v, a, raw, i):
    for _ in range(50):
        with v.get_lock(): v.value += 1
        with a.get_lock(): a[0] += 1
    raw[i] = i + 1
def try_take(lock):
    raise SystemExit(0 if lock.acquire(timeout=0.2) is False else 1)
if __name__ == "__main__":
    for method in ["fork", "forkserver"]:
        ctx = mp.get_context(method)
        v, a, raw = ctx.Value("i", 0), ctx.Array("d", [0.0, 1.5, 2.5]), ctx.RawArray("b", 4)
        ps = [ctx.Process(target=bump, args=(v, a, raw, i)) for i in range(3)]
        for p in ps: p.start()
        for p in ps: p.join()
        print(method, v.value, a[:], a[1:], a[::2], len(a), raw[:], [p.exitcode for p in ps])
    s = mp.Array("c", b"hello"); s.value = b"hi"
    print(s.value, s.raw, mp.Value("d", 1.5).value, mp.RawValue("u", "x").value, mp.Value("i", lock=False))
    held = mp.Value("i").get_lock(); held.acquire(); held.acquire(); p = mp.get_context("fork").Process(target=try_take, args=(held,)); p.start(); p.join()
    held.release(); held.release(); print(type(held).__name__, p.exitcode, held.acquire(False), held)
    try: pickle.dumps(mp.Value("i"))
    except RuntimeError: print("not pickled outside a start")
    r = Region(8); token = r.token; again = pickle.loads(pickle.dumps(r)); again.write(0, b"x")
    print(r.read(0, 1), r.add(4, 2), again.load(4)); r.close(); again.close()
    try: Region.open(token)
    except FileNotFoundError: print("gone with its last holder")
`)).toBe("fork 150 [150.0, 1.5, 2.5] [1.5, 2.5] [150.0, 2.5] 3 [1, 2, 3, 0] [0, 0, 0]\n"
      + "forkserver 150 [150.0, 1.5, 2.5] [1.5, 2.5] [150.0, 2.5] 3 [1, 2, 3, 0] [0, 0, 0]\n"
      + "b'hi' b'hi\\x00lo' 1.5 x c_int(0)\nSharedLock 0 True <SharedLock held>\nnot pickled outside a start\nb'x' 0 2\ngone with its last holder\n");
  }, 120_000);

  it("has zlib, so gzip and zip archives work", async () => {
    expect(await python(`
import binascii, gzip, zipfile, zlib
data = b"ossys " * 1000
packed = zlib.compress(data, 9)
print(zlib.ZLIB_VERSION, len(packed) < 100, zlib.decompress(packed) == data, zlib.crc32(data) == binascii.crc32(data))
print(gzip.decompress(gzip.compress(data)) == data)
with zipfile.ZipFile("/tmp/test.zip", "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("a/hello.txt", "hello from a zip\\n")
    z.writestr("data.bin", data)
with zipfile.ZipFile("/tmp/test.zip") as z:
    print(z.namelist(), z.testzip(), z.getinfo("data.bin").compress_size < 100)
    print(z.read("a/hello.txt"), z.read("data.bin") == data)
`)).toBe(`1.4 True True True\nTrue\n['a/hello.txt', 'data.bin'] None True\nb'hello from a zip\\n' True\n`);
  }, 60_000);

  it("has sqlite3 (a rollback journal, no WAL), shared by processes that take turns writing; and its shell", async () => {
    expect(await python(`
import sqlite3, subprocess, sys
db = "/tmp/test.db"
con = sqlite3.connect(db)
print(con.execute("pragma journal_mode=wal").fetchone()[0], sqlite3.sqlite_version)
con.execute("create table t (who text, n integer)")
con.executemany("insert into t values (?, ?)", [("parent", i) for i in range(3)])
con.commit()
con.execute("begin immediate")
# (Another process, not a fork: SQLite's connections must not cross a fork.)
child = subprocess.Popen([sys.executable, "-c", """if 1:
    import os, sqlite3
    c = sqlite3.connect("/tmp/test.db", timeout=0, isolation_level=None)
    try: c.execute("begin immediate"); os._exit(1)
    except sqlite3.OperationalError as e: busy = str(e)
    c.close()
    print("busy", flush=True)
    c = sqlite3.connect("/tmp/test.db", timeout=30, isolation_level=None)
    for i in range(3):
        c.execute("begin immediate"); c.execute("insert into t values ('child', ?)", (i,)); c.execute("commit")
    os._exit(2 if busy == "database is locked" else 3)
"""], stdout=subprocess.PIPE, text=True)
child.stdout.readline()
con.execute("insert into t values ('parent', 3)")
con.commit()
print(child.wait())
print(con.execute("select who, count(*), sum(n) from t group by who order by who").fetchall())
`)).toMatch(/^delete 3\.\d+\.\d+\n2\n\[\('child', 3, 3\), \('parent', 4, 6\)\]\n$/);
    expect(await s.run(`/usr/bin/sqlite3 -list /tmp/test.db "select count(*) from t; pragma journal_mode;"`, 60_000)).toBe("7\ndelete\n");
  }, 120_000);

  it("has readline (libedit), and imports the standard library from its compiled files", async () => {
    expect(await python(`
import importlib._bootstrap_external as be, readline, sys
compiled = []
was = be.SourceLoader.source_to_code
be.SourceLoader.source_to_code = lambda self, data, path, *a, **k: (compiled.append(path), was(self, data, path, *a, **k))[1]
import csv, rlcompleter, pdb
print(readline.backend, csv.__cached__, compiled)
`)).toBe("editline /usr/lib/python3.14/__pycache__/csv.cpython-314.pyc []\n");
  }, 60_000);

  it("has ctypes, a module loaded when it is imported: C called and calling back, on any thread and in a forked child", async () => {
    expect(await python(`
import ctypes, os, sys, threading
libc = ctypes.CDLL(None)
libc.strtol.restype = ctypes.c_long
libc.strtod.restype = ctypes.c_double
libc.strtod.argtypes = [ctypes.c_char_p, ctypes.c_void_p]
buf = ctypes.create_string_buffer(64)
# (A function of variable arguments says which are fixed, as where the two are passed differently anywhere.)
libc.snprintf.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p]
libc.snprintf(buf, 64, b"%d %s %.2f", ctypes.c_int(42), b"x", ctypes.c_double(1.5))
print(libc.strtol(b"ff", None, 16), libc.strtod(b"2.5", None), buf.value, ctypes.sizeof(ctypes.c_void_p), sys.modules["_ctypes"].__file__)
CMP = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int))
libc.qsort.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, CMP]
libc.qsort.restype = None
def sort(values, cmp):
    a = (ctypes.c_int * len(values))(*values)
    libc.qsort(a, len(values), 4, cmp)
    return list(a)
down = CMP(lambda a, b: b[0] - a[0])
print(sort([3, 1, 5, 2, 4], CMP(lambda a, b: a[0] - b[0])), sort([3, 1, 5], down))
# A callback made on one thread, called on others: one running already, one made later; and one made there, called here.
made, go, got = [], threading.Event(), []
def early():
    made.append(CMP(lambda a, b: a[0] - b[0]))
    go.wait()
    got.append(sort([2, 3, 1], down))
t = threading.Thread(target=early); t.start()
while not made: pass
up = CMP(lambda a, b: a[0] - b[0])
go.set(); t.join()
t = threading.Thread(target=lambda: got.append(sort([9, 7, 8], up))); t.start(); t.join()
print(got, sort([6, 4, 5], made[0]))
# Freed closures' slots are used again: the table does not grow with each.
for i in range(300): sort([2, 1], CMP(lambda a, b: a[0] - b[0]))
# A forked child has the parent's callbacks.
sys.stdout.flush()
pid = os.fork()
if pid == 0:
    print("child", sort([1, 3, 2], down), flush=True)
    os._exit(0)
os.waitpid(pid, 0)
print("parent", sort([1, 3, 2], down))
`)).toBe("255 2.5 b'42 x 1.50' 4 /usr/lib/python3.14/lib-dynload/_ctypes.cpython-314.so\n[1, 2, 3, 4, 5] [5, 3, 1]\n[[3, 2, 1], [7, 8, 9]] [4, 5, 6]\nchild [3, 2, 1]\nparent [3, 2, 1]\n");
    // Python's start is what it was: the module is not loaded until ctypes is imported.
    expect(await s.run(`/bin/python -c "import sys; print('_ctypes' in sys.modules, 'ctypes' in sys.modules)"`, 60_000)).toBe("False False\n");
  }, 120_000);

  it("starts a second time quickly, because the program is already compiled", async () => {
    await s.run(`/bin/python -c "pass"`, 60_000);
    const t = performance.now();
    await s.run(`/bin/python -c "pass"`, 60_000);
    const ms = performance.now() - t;
    console.log(`second Python start: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1500);
  }, 60_000);
});

describe("the ossys Python package", () => {
  it("python -c can import ossys and look up an interface", async () => {
    expect(await s.run(`/bin/python -c "import ossys; print(ossys.lookup('ossys:system/env@1').get('HOME'))"`, 60_000)).toBe("/home\n");
  }, 60_000);

  it("calls interfaces: system variables", async () => {
    expect(await python(`
import ossys
env = ossys.lookup("ossys:system/env@1")
print(env.get("HOME"), env.get("NO_SUCH_VARIABLE"))
env.set("GREETING", "hello from python")
print([name for name, value in env.all()])
`)).toBe("/home None\n['DISPLAY', 'ENV', 'GREETING', 'HOME', 'PAGER', 'PATH', 'PS1', 'TERM', 'USER']\n");
    // The variable is the system's, not just the script's: the Supervisor shows it.
    expect(await s.run("show GREETING")).toBe("GREETING : hello from python\n");
    expect(await s.run("unset GREETING")).toBe("");
  }, 60_000);

  it("uses handles: files through FileSwitch, records, enums and errors", async () => {
    expect(await python(`
import ossys
fs = ossys.lookup("ossys:fs/fileswitch@0.3")
print([m["path"] for m in fs.mounts()])
with fs.root() as root:
    names = sorted(e["name"] for e in root.read_dir())
    print(names)
    with root.open_at("tmp/from-ossys.txt", ["write", "create"], 0o644) as f:
        print(f.write(b"through a handle"))
    info = root.stat_at("tmp/from-ossys.txt")
    print(info["kind"], info["size"])
    with root.open_at("tmp/from-ossys.txt", ["read"], 0) as f:
        print(f.read(7), f.seek(-6, "end"), f.read(100))
    try:
        root.open_at("tmp/missing.txt", ["read"], 0)
    except ossys.Error as e:
        print("error:", e.code)
    root.unlink_at("tmp/from-ossys.txt")
try:
    root.read_dir()
except ValueError as e:
    print("closed:", e)
`)).toBe(
      "['/', '/dev']\n['bin', 'dev', 'home', 'tmp', 'usr']\n16\nregular 16\nb'through' 10 b'handle'\nerror: noent\nclosed: this handle has been closed or given away\n",
    );
  }, 60_000);

  it("calls from any thread, and other threads run while a call waits", async () => {
    expect(await python(`
import ossys, os, threading, time
env = ossys.lookup("ossys:system/env@1")
r, w = os.pipe()
got = []
def writer():
    got.append(env.get("HOME"))
    time.sleep(0.3)
    os.write(w, b"hello")
t = threading.Thread(target=writer); t.start()
print(ossys.handle_of(r).read(5), got)
t.join()
`)).toBe("b'hello' ['/home']\n");
  }, 60_000);

  it("reaches the module manager, and fails clearly on unknown interfaces", async () => {
    expect(await python(`
import ossys
modules = ossys.lookup("ossys:kernel/modules@0.2")
print([m["title"] for m in modules.enumerate()][:3])
# A plain program may not change modules or run trusted commands for itself.
try:
    modules.kill("NoSuchModule")
except ossys.Error as e:
    print("kill:", e.code)
try:
    modules.run_command("rmkill DevFS", ossys.handle_of(1))
except ossys.Error as e:
    print("rmkill:", e.code)
for name in ["ossys:no/such@1", "ossys:fs/fileswitch@9"]:
    try:
        ossys.lookup(name)
    except LookupError as e:
        print(e)
try:
    ossys.lookup("ossys:system/env@1").nonsense()
except AttributeError as e:
    print(e)
`)).toBe(
      "['Kernel', 'FileSwitch', 'MemFS']\nkill: denied\nrmkill: denied\nno bindings for ossys:no/such@1\nno bindings for ossys:fs/fileswitch@9\nossys:system/env@1.1.0 has no method 'nonsense'\n",
    );
  }, 60_000);
});

describe("a venv on a /home kept in a Dropbox (CloudFS: no links, modes for the session only)", () => {
  it("is made with launchers for its pythons, takes a wheel by pip, and runs, scripts and all, after a reload", async () => {
    const dropbox = new FakeDropbox();
    const mount = () => cloudHome(dropbox, "venvcloud");
    // A wheel of one module with a console script; and what is run in the environment.
    expect(await python(`
import zipfile
with zipfile.ZipFile("/tmp/tiny-1.0-py3-none-any.whl", "w") as z:
    z.writestr("tiny/__init__.py", "X = 42\\ndef main():\\n    print('tiny says', X)\\n")
    z.writestr("tiny-1.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: tiny\\nVersion: 1.0\\n")
    z.writestr("tiny-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: hand\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
    z.writestr("tiny-1.0.dist-info/entry_points.txt", "[console_scripts]\\ntiny = tiny:main\\n")
    z.writestr("tiny-1.0.dist-info/RECORD", "")
open("/tmp/venv-make.sh", "w").write("""
/bin/python -m venv /home/venv && read -r line < /home/venv/bin/python3.14 && echo "$line" &&
/home/venv/bin/pip install -q --no-index --disable-pip-version-check /tmp/tiny-1.0-py3-none-any.whl && /bin/bash /tmp/venv.sh
""")
open("/tmp/venv.sh", "w").write("""
/home/venv/bin/python -c "import sys, tiny; print(sys.prefix, sys.base_prefix, sys.executable, tiny.X)"
/home/venv/bin/tiny
. /home/venv/bin/activate; tiny; command -v python
""")
`)).toBe("");
    let unmount = await mount();
    const made = await s.run("/bin/bash /tmp/venv-make.sh", 240_000);
    // (No link could be made: bin/python is a launcher of a few bytes, not a copy of /bin/python.)
    expect(made).toBe("#!/bin/sh\n/home/venv /usr /home/venv/bin/python 42\ntiny says 42\ntiny says 42\n/home/venv/bin/python\n");
    await unmount();
    expect(dropbox.text("/venv/bin/python")).toMatch(/^#!\/bin\/sh\n/);
    // A reload: the modes set are gone (every file reads 0644), and the scripts run by their first line.
    unmount = await mount();
    expect(await s.run(`/bin/python -c "import os; print(oct(os.stat('/home/venv/bin/tiny').st_mode), os.access('/home/venv/bin/tiny', os.X_OK))"`, 60_000)).toBe("0o100644 True\n");
    expect(await s.run("/bin/bash /tmp/venv.sh", 60_000)).toBe("/home/venv /usr /home/venv/bin/python 42\ntiny says 42\ntiny says 42\n/home/venv/bin/python\n");
    await unmount();
  }, 300_000);
});

describe("a program a personality recognises, on a /home kept in a Dropbox", () => {
  it("runs with no execute bit, by path and by name, as a script does; what none recognises is still refused", async () => {
    const unmount = await cloudHome(new FakeDropbox(), "progcloud");
    try {
      // Made in this session with no execute bit, as every file reads after a reload.
      expect(await python(`
import os
os.mkdir("/home/bin")
for name, head in (("prog", b"\\x7fTST"), ("other", b"\\x7fXYZ")):
    with open(f"/home/bin/{name}", "wb") as f: f.write(head)
    print(oct(os.stat(f"/home/bin/{name}").st_mode))
`)).toBe("0o100644\n0o100644\n");
      expect(await s.run(`/bin/bash -c "test -x /home/bin/prog && echo runs; test -x /home/bin/other || echo refused"`)).toBe("runs\nrefused\n");
      expect(await s.run(`/bin/bash -c "/home/bin/prog a b; PATH=/home/bin:/bin prog c"`)).toBe("emulated /home/bin/prog a b\nemulated /home/bin/prog c\n");
      expect(await s.run(`/bin/bash -c "/home/bin/other 2>&1; echo status=$?"`)).toBe("/bin/bash: line 1: /home/bin/other: Permission denied\nstatus=126\n");
    } finally { await unmount(); }
  }, 120_000);
});

describe("cp on a /home kept in a Dropbox", () => {
  it("has Dropbox copy a large file itself (FICLONE), nothing sent from here; a small one is copied through the program", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/big", "x".repeat(2_000_000));
    dropbox.touch("/small", "small");
    const unmount = await cloudHome(dropbox, "cpcloud");
    try {
      expect(await s.run(`/bin/bash -c "echo /home/*"`)).toBe("/home/big /home/small\n");
      dropbox.calls.length = 0;
      expect(await s.run(`/bin/bash -c "cp /home/big /home/big2 && cp /home/small /home/small2 && echo done"`, 60_000)).toBe("done\n");
    } finally { await unmount(); }
    expect(dropbox.calls.filter((c) => /copy|upload|download/.test(c))).toEqual(["files/copy_v2", "files/download", "files/upload"]);
    expect(dropbox.text("/big2")).toBe(dropbox.text("/big"));
    expect(dropbox.text("/small2")).toBe("small");
  }, 120_000);

  it("FICLONE answers as Linux does: EOPNOTSUPP where the filing system never copies, EXDEV across two, EINVAL for a small file", async () => {
    const dropbox = new FakeDropbox();
    dropbox.touch("/big", "x".repeat(2_000_000));
    dropbox.touch("/small", "small");
    const unmount = await cloudHome(dropbox, "clonecloud");
    try {
      expect(await python(`
import errno, fcntl, os
FICLONE = 0x40049409
def clone(src, dst):
    with open(src, "rb") as a, open(dst, "wb") as b:
        os.fstat(a.fileno()); os.fstat(b.fileno())
        try:
            fcntl.ioctl(b.fileno(), FICLONE, a.fileno())
            return "ok"
        except OSError as e:
            return errno.errorcode[e.errno]
with open("/tmp/big", "wb") as f: f.write(b"y" * 2_000_000)
print(clone("/tmp/big", "/tmp/big2"), clone("/tmp/big", "/tmp/big3"), clone("/home/small", "/home/s2"), clone("/home/big", "/tmp/b"), clone("/home/big", "/home/b2"))
`)).toBe("ENOTSUP ENOTSUP EINVAL EXDEV ok\n"); // (ENOTSUP is EOPNOTSUPP)
    } finally { await unmount(); }
    expect(dropbox.calls.filter((c) => c.includes("copy"))).toEqual(["files/copy_v2"]);
  }, 120_000);
});

describe("the Python shell", () => {
  /** Feeds lines to pysh on its standard input and returns its output. */
  async function pysh(lines: string[]): Promise<string> {
    const f = await s.root.openAtAsync("tmp/input.txt", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`${lines.join("\n")}\n`));
    await f.value.dropAsync();
    return python(`
import subprocess
r = subprocess.run(["/bin/pysh"], stdin=open("/tmp/input.txt"), capture_output=True, text=True)
print(r.stdout, end="")
print(r.stderr, end="")
`);
  }

  it("runs as a script through its #! line, mixing Python, *commands and programs", async () => {
    expect(await pysh([
      "x = 6 * 7",
      "print('python:', x)",
      "for i in range(2):",
      "    print('loop', i)",
      "",
      "*show HOME",
      "hello from pysh",
      "cd /tmp",
      "import os; print(os.getcwd())",
      "print(ossys.lookup('ossys:system/env@1').get('USER'))",
      "*nosuchcommand",
      "*rmkill DevFS",
      "1 / 0",
      "print('still running')",
    ])).toBe(
      "python: 42\nloop 0\nloop 1\nHOME : /home\nHello from OSSys!\n  arg 1: from\n  arg 2: pysh\n/tmp\nuser\nNo such command: nosuchcommand\n*rmkill may only be used at the Supervisor's prompt (type supervisor, or press F12)\n"
      + "still running\nTraceback (most recent call last):\n  File \"<pysh>\", line 1, in <module>\nZeroDivisionError: division by zero\n",
    );
  }, 60_000);

  it("is started by the Supervisor through its #! line too", async () => {
    const before = s.host.output().length;
    s.host.type("pysh\r");
    await s.host.waitFor("exit to leave.\n>>> ");
    s.host.type("print('typed at the prompt')\r");
    await s.host.waitFor("typed at the prompt\n>>> ");
    s.host.type("exit\r");
    await s.host.waitFor(">>> exit\n*");
    expect(s.host.output().slice(before)).toMatch(/^pysh\nOSSys Python shell \(Python 3\.14\)\./);
  }, 60_000);
});

describe("pixel surfaces and raw input from Python", () => {
  it("wimp.Surface shows the program's pixels in a canvas, and wimp.poll_input gives raw keys, text, buttons and the wheel", async () => {
    if (!(await s.kernel.load("wimp")).ok) throw new Error("could not load the Wimp");
    const ran = python(`
import _ossys
from ossys import wimp
win = wimp.create_canvas("Surface", 40, 30)
win.set_input(True, True)
s = wimp.Surface(win, 40, 30, "BGRX")
s.fill((255, 128, 0))
s.fill((0, 0, 128), 10, 10, 5, 5)
print(s.present(), s.present((10, 10, 5, 5), (-5, -5, 8, 8)), s.wait(10))
try:
    _ossys.surface_present(s.token, s.pixels, s.stride, [(0, 0, 41, 30)])
except ValueError as e:
    print("refused:", e)
print("ready", flush=True)
while True:
    for e in wimp.poll_input(5000):
        print(e["kind"], e["code"] or e["text"], e["x"], e["y"], e["button"], e["buttons"], e["modifiers"], e["dy"])
        if e["kind"] == "window-resized":
            s.resize(e["x"], e["y"])
            s.fill((1, 2, 3))
            s.present()
            print(s.width, s.height, len(s.pixels))
            raise SystemExit
`);
    await s.host.waitFor("ready", 60_000);
    const open = s.host.displayed.find((c) => c.type === "window-open" && c.kind === "canvas" && c.title === "Surface");
    const id = open?.type === "window-open" ? open.id : -1;
    const pixel = (x: number, y: number) => {
      const attached = s.host.displayed.filter((c) => c.type === "surface-attach" && c.id === id).pop();
      const surface = attached?.type === "surface-attach" ? surfaceOf(attached.buffer) : null;
      const p = surface!.pixels, at = (y * surface!.width + x) * 4;
      return `${surface!.width}x${surface!.height} ${p[at]},${p[at + 1]},${p[at + 2]},${p[at + 3]}`;
    };
    expect([pixel(0, 0), pixel(12, 12), pixel(39, 29)]).toEqual(["40x30 255,128,0,255", "40x30 0,0,128,255", "40x30 255,128,0,255"]);
    const act = async (kind: RawInputKind, more: Partial<Extract<DisplayEvent, { type: "input" }>> = {}) => {
      s.host.user({ type: "input", id, kind, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "", ...more });
      await new Promise((r) => setTimeout(r, 50));
    };
    await act("key-down", { code: "KeyA", key: "a", mods: 1 });
    await act("text", { text: "a" });
    await act("pointer-down", { x: 3, y: 4, button: 3, buttons: 4, clicks: 1 });
    await act("wheel", { x: 6, y: 8, dy: 1 });
    s.host.user({ type: "window-resized", id, width: 20, height: 10 });
    expect(await ran).toBe(
      "1 2 False\nrefused: a rectangle reaches past the end of the pixels\nready\n"
      + "key-down KeyA 0 0 0 0 1 0.0\ntext-input a 0 0 0 0 0 0.0\npointer-down  3 4 3 4 0 0.0\nwheel  6 8 0 0 0 1.0\nwindow-resized  20 10 0 0 0 0.0\n20 10 800\n",
    );
    expect(pixel(19, 9)).toBe("20x10 1,2,3,255");
  }, 90_000);

  it("a surface asks for a density: the window keeps its size, the surface has that many pixels to each of the desktop's; screen_density reads the screen's", async () => {
    const ran = python(`
from ossys import wimp
s = wimp.Surface(wimp.create_canvas("Fine", 40, 30), 40, 30, density=1.5)
t = wimp.Surface(wimp.create_canvas("Plain", 40, 30), 40, 30)
print(wimp.screen_density(), s.density, s.width, s.height, len(s.pixels), t.density, t.width)
`);
    expect(await ran).toBe("1.0 1.5 60 45 10800 1 40\n");
    // (The Wimp module's own command to the page, beyond the kernel's.)
    expect(s.host.displayed.some((c) => { const d = c as unknown as { type: string; density?: number }; return d.type === "window-density" && d.density === 1.5; })).toBe(true);
  }, 60_000);
});

/**
 * A language model of 90 KB, made here: one layer that adds nothing, over the 256 bytes as tokens, so that what follows a
 * byte is what `says` gives after it, a chain that ends the answer at its last.
 */
function smallModel(says: string): Uint8Array {
  const vocab = 259, dim = 32, byte = (c: string) => 3 + c.charCodeAt(0), end = 2;
  const out: Uint8Array[] = [];
  const bytes = (n: number, set: (v: DataView) => void) => { const b = new Uint8Array(n); set(new DataView(b.buffer)); out.push(b); };
  const u32 = (n: number) => bytes(4, (v) => v.setUint32(0, n, true)), u64 = (n: number) => bytes(8, (v) => v.setBigUint64(0, BigInt(n), true));
  const f32 = (n: number) => bytes(4, (v) => v.setFloat32(0, n, true));
  const str = (t: string) => { const b = new TextEncoder().encode(t); u64(b.length); out.push(b); };
  const array = <T>(type: number, items: T[], put: (item: T) => void) => { u32(9); u32(type); u64(items.length); items.forEach(put); };
  const meta: [string, () => void][] = [
    ["general.architecture", () => { u32(8); str("llama"); }],
    ...([["context_length", 512], ["embedding_length", dim], ["block_count", 1], ["feed_forward_length", dim], ["attention.head_count", 1]] as const)
      .map(([k, n]): [string, () => void] => [`llama.${k}`, () => { u32(4); u32(n); }]),
    ["llama.attention.layer_norm_rms_epsilon", () => { u32(6); f32(1e-5); }],
    ["tokenizer.ggml.model", () => { u32(8); str("llama"); }],
    ["tokenizer.ggml.tokens", () => array(8, ["<unk>", "<s>", "</s>", ...Array.from({ length: 256 }, (_, i) => `<0x${i.toString(16).toUpperCase().padStart(2, "0")}>`)], str)],
    ["tokenizer.ggml.scores", () => array(6, Array(vocab).fill(0) as number[], f32)],
    ["tokenizer.ggml.token_type", () => array(5, Array.from({ length: vocab }, (_, i) => (i === 0 ? 2 : i < 3 ? 3 : 6)), u32)],
    ["tokenizer.chat_template", () => { u32(8); str("{% for m in messages %}{{ '<|im_start|>' + m['role'] + '\\n' + m['content'] + '<|im_end|>\\n' }}{% endfor %}{% if add_generation_prompt %}{{ '<|im_start|>assistant\\n' }}{% endif %}"); }],
  ];
  // Each token a direction of its own, near enough; a token's place in the output is the direction of the one before it.
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5;
  const embed = Array.from({ length: vocab }, () => { const v = Array.from({ length: dim }, random), l = Math.hypot(...v); return v.map((x) => x / l); });
  const next = Array.from({ length: vocab }, () => Array(dim).fill(0) as number[]);
  [...says].forEach((c, i) => { next[i + 1 < says.length ? byte(says[i + 1]!) : end] = embed[byte(c)]!; });
  const zeros = Array(dim * dim).fill(0) as number[], ones = Array(dim).fill(1) as number[];
  const tensors: [string, number[], number[]][] = [
    ["token_embd.weight", [dim, vocab], embed.flat()], ["output_norm.weight", [dim], ones], ["output.weight", [dim, vocab], next.flat()],
    ["blk.0.attn_norm.weight", [dim], ones], ["blk.0.ffn_norm.weight", [dim], ones],
    ...["attn_q", "attn_k", "attn_v", "attn_output", "ffn_gate", "ffn_down", "ffn_up"].map((n): [string, number[], number[]] => [`blk.0.${n}.weight`, [dim, dim], zeros]),
  ];
  out.push(new TextEncoder().encode("GGUF")); u32(3); u64(tensors.length); u64(meta.length);
  for (const [key, put] of meta) { str(key); put(); }
  let at = 0;
  for (const [name, shape, data] of tensors) { str(name); u32(shape.length); shape.forEach(u64); u32(0); u64(at); at += data.length * 4; }
  out.push(new Uint8Array((32 - (out.reduce((n, b) => n + b.length, 0) % 32)) % 32));
  for (const [, , data] of tensors) out.push(new Uint8Array(Float32Array.from(data).buffer));
  return Uint8Array.from(Buffer.concat(out));
}

describe("ask, on llama.cpp", () => {
  const put = async (path: string, data: Uint8Array) => {
    const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(data);
    await f.value.dropAsync();
  };
  it("answers a question, a file and standard input with the model it is given; says what is too long; downloads nothing unless told yes", async () => {
    await put("tmp/small.gguf", smallModel("\nYes."));
    await put("tmp/ask.sh", new TextEncoder().encode(`
      say() { "$@" 2>/tmp/said; echo "=$? $(</tmp/said)"; }
      say ask -m /tmp/small.gguf Is it so?
      echo 'Is it?' > /tmp/q
      say ask -m /tmp/small.gguf -t 2 -f /tmp/q
      say ask -m /tmp/small.gguf < /tmp/q
      python -c 'print(9000 * "?")' > /tmp/q
      say ask -m /tmp/small.gguf < /tmp/q
      say ask Is it so?
    `));
    const all = s.run("/bin/bash /tmp/ask.sh", 100_000);
    // (Typed while bash runs, for the last, which asks whether to download a model.)
    s.host.type("n\r");
    const said = (await all).replace(/\(reading[^)]*\)/g, "").replaceAll("\r\x1b[K", "");
    expect(said).toMatch(/Yes\.\n=0 *\nYes\.\n=0 *\nYes\.\n=0 *\n=1 ask: that is too long: ask takes about 5,000 words/);
    expect(said).toMatch(/=1 ask needs a language model[^]*Apache-2\.0[^]*1\.02 GB[^]*nothing was downloaded/);
  }, 120_000);

  it("uses the graphics card where the answer should come sooner by it, and not where it fails", async () => {
    // (Stand-ins for the card and for llama-bench, which say what they are told to; the model's program is the real one.)
    await put("tmp/granite-4.0-1b-Q4_K_M.gguf", smallModel("\nYes."));
    await put("bin/webgpuinfo", new TextEncoder().encode(`#!/bin/python\nprint('graphics card: maker "acme", kind "one"\\n16-bit numbers: yes; subgroups: no')\n`));
    await put("usr/bin/llama-bench", new TextEncoder().encode(`#!/bin/python
import json, os, sys, time
card = os.environ.get("OSSYS_WEBGPU") != "0"
if card and os.path.exists("/tmp/card"):
    sys.exit("ggml_webgpu: Device error! Reason: 3, Message: too large")
if card:
    time.sleep(1)
for run in (512, 0, 1000 if card else 100), (0, 16, 50):
    print(json.dumps(dict(zip(("n_prompt", "n_gen", "avg_ts"), run), avg_ns=1000, n_threads=8, samples_ts=[run[2]] * 3)))
`));
    await put("tmp/card.py", new TextEncoder().encode(`
import json, os, subprocess
os.makedirs("/var/cache/models")
for name in ("/bin/webgpuinfo", "/usr/bin/llama-bench"):
    os.chmod(name, 0o755)
def ask(*args):
    print(*(line for line in subprocess.run(["ask", "-m", "/tmp/granite-4.0-1b-Q4_K_M.gguf", *args], capture_output=True, text=True).stdout.splitlines() if line.startswith(("For", "Yes", "   8 threads"))), sep="\\n")
ask("--speed")
print(len(json.load(open("/var/cache/models/faster.json"))), "kept")
open("/tmp/card", "w").close()
ask("--speed")
ask("Is it so?")
for name in ("/bin/webgpuinfo", "/usr/bin/llama-bench", "/var/cache/models/faster.json"):
    os.remove(name)
os.rmdir("/var/cache/models")
`));
    const said = await s.run("/bin/python /tmp/card.py", 100_000);
    expect(said).toMatch(/ 8 threads, reading 512 +100\.0 .*\n.* writing 16 +50\.0 .*\n.* reading 512 +1000\.0 /);
    expect(said).toMatch(/For a text of 100 tokens ask uses the processor: about 5 s; the graphics card, acme one, about [56]\n/);
    expect(said).toMatch(/For a text of 7000 tokens ask uses the graphics card: acme one, about 1\d s; the processor about 7\d\n/);
    expect(said).toMatch(/\n1 kept\n[^]*\nFor a text of 100 tokens ask uses the processor: not the graphics card, acme one: it failed: too large \(ask --speed tries it again\)\n[^]*\nYes\.\n/);
  }, 120_000);
});
