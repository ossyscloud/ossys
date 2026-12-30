// The scientific Python (/bin/python-sci) loading Pyodide's wheels, on the whole stack in Node.
// The wheels are fetched, not kept in the
// repository: `python3 toolchains/ports/python-sci/fetch-wheels.py` puts Pyodide's index and the
// packages these tests use in .cache/pyodide, and each test is skipped when what it needs is not there.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags, surfaceOf } from "@ossys/abi";
import type { DisplayEvent } from "@ossys/kernel";
import { pythonBuilt, pythonFiles, pythonLib, pythonOut } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const sci = new URL("bin/python-sci", pythonOut);
const index = new URL("../../../.cache/pyodide/", import.meta.url);
const lock = existsSync(new URL("pyodide-lock.json", index)) ? JSON.parse(readFileSync(new URL("pyodide-lock.json", index), "utf8")) as { packages: Record<string, { file_name: string; depends: string[] }> } : null;
/** Whether the index here has a package and everything it needs. */
function have(name: string): boolean {
  const p = lock?.packages[name];
  return !!p && existsSync(new URL(p.file_name, index)) && p.depends.every(have);
}
const ready = pythonBuilt && existsSync(sci);

let s: Stack;
beforeAll(async () => {
  if (!ready) return;
  const files = pythonFiles({ "bin/python-sci": sci });
  for (const f of readdirSync(new URL(`${pythonLib}/`, pythonOut))) if (f.includes("wasm32-emscripten")) files[`${pythonLib}/${f}`] = new URL(`${pythonLib}/${f}`, pythonOut);
  // (The index, as a directory sci-install can be pointed at: only the files the tests need.)
  if (lock) {
    files["tmp/pyodide/pyodide-lock.json"] = new URL("pyodide-lock.json", index);
    for (const p of Object.values(lock.packages)) if (existsSync(new URL(p.file_name, index))) files[`tmp/pyodide/${p.file_name}`] = new URL(p.file_name, index);
  }
  s = await bootStack(files);
}, 300_000);

async function python(script: string, timeout = 300_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python-sci /tmp/script.py", timeout);
}
const install = (names: string) => s.run(`/bin/python-sci -m ossys.pyodide --index /tmp/pyodide ${names}`, 300_000);

describe.skipIf(!ready)("the scientific Python", () => {
  it("is a Python of its own: Pyodide's extension suffix, its own site-packages, ctypes calling C and called back", async () => {
    expect(await python(`
import ctypes, site, sys, sysconfig
print(sys.implementation._multiarch, sysconfig.get_config_var("EXT_SUFFIX"), site.getusersitepackages())
libc = ctypes.CDLL(None)
libc.strtol.restype = ctypes.c_long
print(libc.strlen(b"seven!!"), libc.strtol(b"-42", None, 10), libc.abs(-5))
# (What a library built by Emscripten is given: errno in WASI's numbers, its struct stat.)
buf = ctypes.create_string_buffer(96)
print(libc.__ossys_em_stat(b"/nonexistent", buf), ctypes.c_int.from_address(libc.__ossys_em___errno_location()).value)
print(libc.__ossys_em_stat(b"/tmp/script.py", buf), int.from_bytes(buf.raw[24:32], "little") > 0)
CMP = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int))
a = (ctypes.c_int * 5)(3, 1, 5, 2, 4)
libc.qsort.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, CMP]
libc.qsort(a, 5, 4, CMP(lambda x, y: y[0] - x[0]))
print(list(a))
import readline, sqlite3
print(readline.backend, sqlite3.connect(":memory:").execute("select sqlite_version() > '3.5'").fetchone())
# multiprocessing's shared objects take ctypes types too, in a forked child as well.
import multiprocessing as mp, os
v, a = mp.Value(ctypes.c_double, 2.5), mp.Array(ctypes.c_int, 3)
if os.fork() == 0: v.value += 1; a[2] = 7; os._exit(0)
os.wait(); print(v.value, a[:])
`)).toBe(`wasm32-emscripten .cpython-314-wasm32-emscripten.so /home/.local/lib/python3.14-sci/site-packages\n7 -42 5\n-1 44\n0 True\n[5, 4, 3, 2, 1]\neditline (1,)\n3.5 [0, 0, 7]\n`);
  }, 300_000);

  it("ctypes callbacks called by C after the program's memory has grown", async () => {
    // (A callback made, memory grown past it, then called by C: by qsort, by bsearch while the callback
    // itself grows memory and C's result is read after, and by a C signal handler with no ctypes call running.)
    expect(await python(`
import ctypes, os, signal
libc = ctypes.CDLL(None)
CMP = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int))
down = CMP(lambda x, y: y[0] - x[0])
HANDLER = ctypes.CFUNCTYPE(None, ctypes.c_int)
heard = []
handler = HANDLER(lambda n: heard.append(n))
libc.signal.argtypes = [ctypes.c_int, HANDLER]
libc.signal.restype = ctypes.c_void_p
libc.signal(signal.SIGUSR1, handler)
big = [bytearray(64 << 20)]
a = (ctypes.c_int * 6)(3, 1, 6, 5, 2, 4)
libc.qsort.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, CMP]
libc.qsort(a, 6, 4, down)
print(list(a))
def grow(x, y):
    big.append(bytearray(16 << 20))
    return y[0] - x[0]
libc.bsearch.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, CMP]
libc.bsearch.restype = ctypes.POINTER(ctypes.c_int)
key = ctypes.c_int(2)
found = libc.bsearch(ctypes.byref(key), a, 6, 4, CMP(grow))
print(found[0], len(big) > 1)
big.append(bytearray(64 << 20))
os.kill(os.getpid(), signal.SIGUSR1)
print(heard == [signal.SIGUSR1])
`)).toBe("[6, 5, 4, 3, 2, 1]\n2 True\nTrue\n");
  }, 300_000);

  it.skipIf(!have("numpy") || !have("kiwisolver"))("loads numpy and kiwisolver: the trampoline, C++ exceptions, errors raised across", async () => {
    expect(await install("numpy kiwisolver")).toMatch(/sci-install: \d+ installed\n$/);
    expect(await python(`
import numpy as np, kiwisolver as kiwi
print(np.linalg.inv(np.array([[1., 2.], [3., 4.]])).round(6).tolist())
print(float((np.sqrt(np.arange(1_000_000.0)) + np.sin(np.arange(1_000_000.0))).sum().round(3)))
try:
    np.array([1, 2]) @ np.array([1, 2, 3])
except ValueError as e:
    print("ValueError", "mismatch" in str(e))
x = kiwi.Variable("x"); s = kiwi.Solver(); s.addConstraint(x == 1)
try:
    s.addConstraint(x == 2)
except kiwi.UnsatisfiableConstraint:
    print("UnsatisfiableConstraint")
`)).toBe(`[[-2.0, 1.0], [1.5, -0.5]]\n666666166.692\nValueError True\nUnsatisfiableConstraint\n`);
  }, 300_000);

  it.skipIf(!have("numpy"))("forks when no library built by Emscripten is running, and refuses, saying why, when one is", async () => {
    expect(await python(`
import os, numpy as np
pid = os.fork()
if pid == 0:
    os._exit(int(np.arange(4).sum()))
print("child", os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
np.frompyfunc(lambda v: os.fork(), 1, 1)(np.arange(1))
print("not reached")
`)).toMatch(/^child 6\n.*fork was called while .*_multiarray_umath.*was running \(a library built by Emscripten, whose frames cannot be suspended\): not supported\n(.*\n)?Return code 134\n$/s);
  }, 300_000);

  it.skipIf(!have("pandas") || !have("matplotlib"))("runs pandas and matplotlib (Agg, a PNG in /tmp)", async () => {
    await install("pandas matplotlib");
    expect(await python(`
import io, numpy as np, pandas as pd, matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
df = pd.DataFrame({"k": list("abacb"), "v": [1, 2, 3, 4, 5]})
print(df.groupby("k")["v"].sum().to_dict(), pd.read_csv(io.StringIO(df.to_csv(index=False))).equals(df))
fig, ax = plt.subplots(); ax.plot(np.arange(10) ** 2); fig.savefig("/tmp/plot.png")
print(open("/tmp/plot.png", "rb").read(4))
`)).toBe(`{'a': 4, 'b': 7, 'c': 4} True\nb'\\x89PNG'\n`);
  }, 600_000);

  it.skipIf(!have("matplotlib"))("shows matplotlib's figures in desktop windows (ossys.mpl, the default once installed): pixels, events, toolbar, resize, show() until closed", async () => {
    if (!(await s.kernel.load("wimp")).ok) throw new Error("could not load the Wimp");
    await install("matplotlib");
    await s.root.createDirAtAsync("run", 0o755);
    const ran = python(`
import matplotlib, matplotlib.pyplot as plt
print(matplotlib.get_backend())
fig, ax = plt.subplots(figsize=(3, 2), dpi=100)
ax.plot([0, 1], [0, 1], color="red", linewidth=8)
got = []
fig.canvas.mpl_connect("button_press_event", lambda e: got.append(f"press {e.button.name} {e.xdata:.1f} {e.ydata:.1f} {e.dblclick}"))
fig.canvas.mpl_connect("key_press_event", lambda e: got.append(f"key {e.key}"))
fig.canvas.mpl_connect("scroll_event", lambda e: got.append(f"scroll {e.button}"))
drawn = fig.canvas.mpl_connect("draw_event", lambda e: (print("drawn", flush=True), fig.canvas.mpl_disconnect(drawn)))
plt.show()
print(*got, sep="\\n")
print(fig.canvas.toolbar.mode.name, fig.get_size_inches().tolist(), plt.get_fignums())
fig.savefig("/tmp/fig.svg"); print(open("/tmp/fig.svg").read(5))
`);
    await s.host.waitFor("drawn", 120_000);
    const open = s.host.displayed.find((c) => c.type === "window-open" && c.kind === "canvas" && c.title === "Figure 1");
    const id = open?.type === "window-open" ? open.id : -1;
    const pixel = (x: number, y: number) => {
      const attached = s.host.displayed.filter((c) => c.type === "surface-attach" && c.id === id).pop();
      const surface = attached?.type === "surface-attach" ? surfaceOf(attached.buffer) : null;
      const p = surface!.pixels, at = (y * surface!.width + x) * 4;
      return `${surface!.width}x${surface!.height} ${p[at]},${p[at + 1]},${p[at + 2]},${p[at + 3]}`;
    };
    // ("drawn" is said as Agg finishes; the pixels reach the surface just after.)
    for (let i = 0; i < 100 && pixel(153, 101) !== "300x200 255,0,0,255"; i++) await new Promise((r) => setTimeout(r, 50));
    expect([pixel(0, 0), pixel(153, 101)]).toEqual(["300x200 255,255,255,255", "300x200 255,0,0,255"]);
    const act = async (event: DisplayEvent) => { s.host.user(event); await new Promise((r) => setTimeout(r, 100)); };
    const input = { type: "input", id, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "" } as const;
    await act({ ...input, kind: "pointer-down", x: 153, y: 101, button: 1, buttons: 1, clicks: 2 });
    await act({ ...input, kind: "key-down", code: "KeyA", key: "a", mods: 2 });
    await act({ ...input, kind: "wheel", x: 153, y: 101, dy: 1 });
    await act({ type: "form-button", id, name: "zoom" });
    await act({ type: "window-resized", id, width: 400, height: 300 });
    await new Promise((r) => setTimeout(r, 2000));
    expect(pixel(0, 0)).toBe("400x300 255,255,255,255");
    s.host.user({ type: "window-closed", id });
    expect(await ran).toBe("module://ossys.mpl\ndrawn\npress LEFT 0.5 0.5 True\nkey ctrl+a\nscroll down\nZOOM [4.0, 3.0] []\n<?xml\n");
  }, 600_000);

  it.skipIf(!have("scipy"))("runs scipy with OpenBLAS, found along its runtime path", async () => {
    await install("scipy");
    expect(await python(`
import numpy as np
from scipy import linalg, optimize
print(linalg.solve([[3., 2.], [1., 2.]], [2., 0.]).round(6).tolist())
r = optimize.minimize(lambda p: (p[0] - 1) ** 2 + (p[1] + 2) ** 2, [0., 0.])
print(r.success, r.x.round(4).tolist())
`)).toBe(`[1.0, -0.5]\nTrue [1.0, -2.0]\n`);
  }, 600_000);
});
