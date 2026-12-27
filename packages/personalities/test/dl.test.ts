// Dynamic linking on the whole stack in Node: dltest and
// dltest-threads (programs/posix) load the libraries built from programs/posix/dl, through fork,
// longjmp and threads; Python imports an extension module (fixtures/spam.c) built here, and NumPy,
// matplotlib and pandas, C and C++ modules with libc++.so; SymPy, SciPy (on libopenblas.so) and scikit-learn.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { pythonFiles, pythonLib, pythonOut } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const repo = new URL("../../../", import.meta.url);
const programs = new URL(".cache/programs/posix/", repo);
if (!existsSync(new URL("dltest.wasm", programs))) throw new Error("The test programs are not built. Run: pnpm image");

/** What dltest printed, less its "ok" and "info" lines: only the verdict when all is well. */
const verdict = (out: string) => out.split("\n").filter((l) => !l.startsWith("ok ") && !l.startsWith("info "));

describe("dlopen, dlsym, dlclose and dlerror in C (dltest)", () => {
  let s: Stack;
  beforeAll(async () => {
    const files: Record<string, URL> = {
      "bin/dltest": new URL("dltest.wasm", programs),
      "bin/dltest-threads": new URL("dltest-threads.wasm", programs),
    };
    for (const lib of ["libdltest", "libdlbase", "libdltest-threads", "libdlbase-threads", "libdlnext-threads", "libdllate-threads", "libdlother-threads"]) files[`lib/${lib}.so`] = new URL(`lib/${lib}.so`, programs);
    s = await bootStack(files);
  }, 60_000);

  it("loads a library and the one it needs, and both call into the program; fork and longjmp cross it", async () => {
    const out = await s.run("/bin/dltest /lib", 60_000);
    if (out.includes("FAIL")) console.log(out);
    expect(verdict(out)).toEqual(["dltest: all passed", ""]);
    console.log(out.split("\n").find((l) => l.startsWith("info dlopen")));
  }, 60_000);

  it("in a program with threads: a thread made later has the library, with its own thread-local storage; dlopen while others run, from any thread", async () => {
    const out = await s.run("/bin/dltest-threads /lib", 60_000);
    if (out.includes("FAIL")) console.log(out);
    expect(verdict(out)).toEqual(["dltest: all passed", ""]);
  }, 60_000);
});

describe("a Python extension module", () => {
  // Python's headers are in the port's source tree, which its recipe keeps.
  const version = pythonLib.replace(/^usr\/lib\/python/, "");
  const source = readdirSync(new URL(".cache/ports/", repo)).find((n) => n.startsWith(`Python-${version}.`));
  const suffix = `.cpython-${version.replace(".", "")}.so`;
  let s: Stack;

  beforeAll(async () => {
    const python = readFileSync(new URL("bin/python", pythonOut));
    if (!Buffer.from(python).includes("dl_open")) throw new Error("This Python cannot load extension modules: rebuild it (toolchains/ports/python/build.sh)");
    if (!source) throw new Error(`Python's source tree is not in .cache/ports: run toolchains/ports/python/build.sh`);
    const tree = new URL(`.cache/ports/${source}/`, repo);
    const ext = new URL(`lib/spam${suffix}`, programs);
    execFileSync(new URL("toolchains/musl/ossys-cc", repo).pathname, [
      "-dynamic", "-pthread", "-O2", "-fPIC", "-shared", "-I", new URL("Include", tree).pathname, "-I", tree.pathname,
      "-o", ext.pathname, new URL("fixtures/spam.c", import.meta.url).pathname,
    ], { stdio: "inherit" });
    s = await bootStack(pythonFiles({ [`${pythonLib}/site-packages/spam${suffix}`]: ext }));
  }, 120_000);

  it("is imported, calls back into Python (which forks), and works from another thread", async () => {
    const f = await s.root.openAtAsync("tmp/ext.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import importlib.machinery, os, threading, time
t = time.perf_counter()
import spam
took = time.perf_counter() - t
print(importlib.machinery.EXTENSION_SUFFIXES[0], spam.__file__.split("/")[-1], spam.answer, spam.add(2, 3))
def forked(x):
    pid = os.fork()
    if pid == 0:
        os._exit(x)
    return os.waitpid(pid, 0)[1] >> 8
print(spam.call(forked))
try:
    spam.call(lambda x: 1 / 0)
except ZeroDivisionError:
    print("raised")
r = []
th = threading.Thread(target=lambda: r.append(spam.add(40, 2)))
th.start(); th.join()
print(r, spam.calls())
print(f"info import took {took * 1000:.1f} ms")
`));
    await f.value.dropAsync();
    const out = await s.run("/bin/python /tmp/ext.py", 60_000);
    console.log(out.split("\n").find((l) => l.startsWith("info ")));
    expect(verdict(out).join("\n")).toBe(`${suffix} spam${suffix} 42 5\n21\nraised\n[42] 4\n`);
  }, 60_000);
});

describe("NumPy, matplotlib and pandas in /bin/python (C and C++ extension modules, toolchains/ports/numpy, matplotlib and pandas)", () => {
  let s: Stack;
  beforeAll(async () => {
    if (!existsSync(new URL(`${pythonLib}/site-packages/matplotlib/`, pythonOut))) throw new Error("NumPy and matplotlib are not built: pnpm ports numpy matplotlib");
    if (!existsSync(new URL(`${pythonLib}/site-packages/pandas/`, pythonOut))) throw new Error("pandas is not built: pnpm ports pandas");
    s = await bootStack(pythonFiles());
  }, 120_000);

  it("computes, catches C++ exceptions turned into Python's, and draws a figure to a PNG", async () => {
    const f = await s.root.openAtAsync("tmp/np.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import time
t = time.perf_counter()
import numpy as np
took = time.perf_counter() - t
a = np.arange(6.0).reshape(2, 3)
print(np.__version__, a.sum(), np.allclose(np.linalg.inv([[2.0, 1.0], [1.0, 1.0]]), [[1, -1], [-1, 2]]), np.fft.fft([1, 0, 0, 0]).real.tolist())
try:
    a.reshape(4, 4)
except ValueError:
    print("ValueError")
t = time.perf_counter()
import matplotlib, matplotlib.pyplot as plt, matplotlib._path
took_mpl = time.perf_counter() - t
try:
    matplotlib._path.point_in_path("x", 1, None, None, False)
except TypeError:
    print("TypeError", matplotlib.get_backend())
import kiwisolver
x = kiwisolver.Variable("x"); solver = kiwisolver.Solver(); solver.addConstraint(x >= 3); solver.updateVariables()
fig, ax = plt.subplots(figsize=(2, 1.5), dpi=50)
ax.plot([0, 1, 2], [0, 1, 4]); ax.contourf(np.outer(np.arange(4.0), np.arange(4.0))); ax.set_title("Plot")
fig.savefig("/tmp/plot.png")
from PIL import Image
im = Image.open("/tmp/plot.png")
print(x.value(), im.size, im.mode)
print(f"info import numpy took {took * 1000:.0f} ms, matplotlib {took_mpl * 1000:.0f} ms")
`));
    await f.value.dropAsync();
    const out = await s.run("/bin/python -W ignore /tmp/np.py", 120_000);
    console.log(out.split("\n").find((l) => l.startsWith("info ")));
    expect(verdict(out).join("\n")).toBe(
      "2.5.5 15.0 True [1.0, 1.0, 1.0, 1.0]\nValueError\nTypeError module://ossys.mpl\n3.0 (100, 75) RGBA\n",
    );
  }, 120_000);

  it("pandas groups, resamples a time series, knows a time zone, merges, and writes and reads a CSV file", async () => {
    const f = await s.root.openAtAsync("tmp/pd.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import time
t = time.perf_counter()
import pandas as pd
took = time.perf_counter() - t
df = pd.DataFrame({"k": ["a", "b", "a", "c", "b", "a"], "v": [1, 2, 3, 4, 5, 6], "w": [0.5, 1.5, 2.5, 3.5, 4.5, 5.5]})
g = df.groupby("k").agg(n=("v", "size"), total=("v", "sum"), mean=("w", "mean"))
print(pd.__version__, df.shape, g.to_dict("list"))
ts = pd.Series(range(6), index=pd.date_range("2026-07-01", periods=6, freq="12h"))
print(ts.resample("D").sum().tolist(), ts.index.tz_localize("Europe/London")[0])
m = df.merge(pd.DataFrame({"k": ["a", "b"], "name": ["alpha", "beta"]}), on="k", how="left")
print(m["name"].tolist()[:4], int(m["name"].isna().sum()))
df.to_csv("/tmp/df.csv", index=False)
back = pd.read_csv("/tmp/df.csv")
print(back.equals(df), open("/tmp/df.csv").read().splitlines()[:2])
print(f"info import pandas took {took * 1000:.0f} ms")
`));
    await f.value.dropAsync();
    const out = await s.run("/bin/python /tmp/pd.py", 120_000);
    console.log(out.split("\n").find((l) => l.startsWith("info ")));
    expect(verdict(out).join("\n")).toBe(
      "3.1.2 (6, 3) {'n': [3, 2, 1], 'total': [10, 7, 4], 'mean': [2.8333333333333335, 3.0, 3.5]}\n[1, 5, 9] 2026-07-01 00:00:00+01:00\n['alpha', 'beta', 'alpha', nan] 1\nTrue ['k,v,w', 'a,1,0.5']\n",
    );
  }, 120_000);
});

const sitePackage = (name: string) => existsSync(new URL(`${pythonLib}/site-packages/${name}/`, pythonOut));

describe("SymPy, SciPy and scikit-learn in /bin/python (toolchains/ports/sympy, scipy with openblas, and scikit-learn)", () => {
  let s: Stack;
  beforeAll(async () => {
    s = await bootStack(pythonFiles({}, { sci: true }));
  }, 120_000);
  const python = async (name: string, script: string): Promise<string> => {
    const f = await s.root.openAtAsync(`tmp/${name}.py`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(script));
    await f.value.dropAsync();
    const out = await s.run(`/bin/python /tmp/${name}.py`, 240_000);
    console.log(out.split("\n").find((l) => l.startsWith("info ")));
    return verdict(out).join("\n");
  };

  it.skipIf(!sitePackage("sympy"))("SymPy integrates and solves", async () => {
    const out = await python("sy", `
import time
t = time.perf_counter()
import sympy
took = time.perf_counter() - t
from sympy import symbols, integrate, solve, sin, exp, oo, Rational, pi, diff
x = symbols("x")
print(sympy.__version__, integrate(sin(x) ** 2, x), integrate(exp(-x ** 2), (x, -oo, oo)), solve(x ** 2 - 5 * x + 6, x))
print(diff(x ** 3 * sin(x), x), Rational(1, 3) + Rational(1, 6), sympy.N(pi, 30))
print(f"info import sympy took {took * 1000:.0f} ms")
`);
    expect(out).toBe("1.14.0 x/2 - sin(x)*cos(x)/2 sqrt(pi) [2, 3]\nx**3*cos(x) + 3*x**2*sin(x) 1/2 3.14159265358979323846264338328\n");
  }, 240_000);

  it.skipIf(!sitePackage("scipy"))("SciPy solves and factorizes with LAPACK, minimizes, integrates, transforms, and knows sparse matrices, special functions and distributions", async () => {
    const out = await python("sp", `
import time
t = time.perf_counter()
import scipy
took = time.perf_counter() - t
t = time.perf_counter()
import scipy.linalg
took_linalg = time.perf_counter() - t
import numpy as np
from scipy import linalg, optimize, integrate, fft, sparse, special, stats
from scipy.sparse.linalg import spsolve
close = lambda a, b: bool(np.allclose(a, b, atol=1e-6))
print(scipy.__version__, close(linalg.solve([[3.0, 1], [1, 2]], [9.0, 8]), [2, 3]), close(linalg.eigvalsh([[2.0, 1], [1, 2]]), [1, 3]))
# Each LAPACK precision, and the routines that take character arguments and callbacks (schur with a sort).
rng = np.random.default_rng(1)
ok = []
for dt in (np.float32, np.float64, np.complex64, np.complex128):
    a = rng.standard_normal((12, 12)).astype(dt)
    if np.iscomplexobj(a): a = a + 1j * rng.standard_normal((12, 12)).astype(dt)
    tol = dict(atol=1e-3) if dt in (np.float32, np.complex64) else dict(atol=1e-9)
    u, sv, vh = linalg.svd(a); q, r = linalg.qr(a); T, Z, sdim = linalg.schur(a, output="complex", sort="lhp"); x = linalg.lstsq(a, a[:, :2])[0]
    ok.append(np.allclose((u * sv) @ vh, a, **tol) and np.allclose(q @ r, a, **tol) and np.allclose(Z @ T @ Z.conj().T, a, **tol) and np.allclose(a @ x, a[:, :2], **tol) and np.allclose(linalg.inv(a) @ a, np.eye(12), **tol))
print(ok, linalg.lapack.ilaver(), float(linalg.blas.ddot([1.0, 2], [3.0, 4])), complex(linalg.blas.zdotc([1j, 2], [1j, 2])))
m = optimize.minimize(lambda v: (v[0] - 1) ** 2 + (v[1] + 2) ** 2, [0.0, 0.0])
lp = optimize.linprog([-1, -2], A_ub=[[1, 1]], b_ub=[4], bounds=[(0, 1), (0, 3)])
print(close(m.x, [1, -2]), close(lp.x, [1, 3]), close(integrate.quad(lambda v: 4 / (1 + v * v), 0, 1)[0], np.pi), close(integrate.solve_ivp(lambda t, y: -y, (0, 1), [1.0], rtol=1e-9, atol=1e-9).y[0, -1], np.exp(-1)))
A = sparse.csr_array([[4.0, 1, 0], [1, 4, 1], [0, 1, 4]])
print(close(fft.ifft(fft.fft([1.0, 2, 3, 4])).real, [1, 2, 3, 4]), fft.fft([1.0, 0, 0, 0]).real.tolist(), A.nnz, close(A @ spsolve(A.tocsc(), np.array([1.0, 2, 3])), [1, 2, 3]))
print(close(special.gamma(5), 24), close(special.erf(1), 0.8427007929), close(special.jv(0, 1), 0.7651976866), close(stats.norm.cdf(1.96), 0.9750021049), close(stats.norm.ppf(0.975), 1.959963985), close(stats.t.sf(2.0, 10), 0.0366939804))
try:
    import scipy.odr
except ModuleNotFoundError:
    print("no scipy.odr")
print(f"info import scipy took {took * 1000:.0f} ms, scipy.linalg {took_linalg * 1000:.0f} ms more")
`);
    expect(out).toBe(
      "1.18.1 True True\n[True, True, True, True] (3, 12, 0) 11.0 (5+0j)\nTrue True True True\nTrue [1.0, 1.0, 1.0, 1.0] 7 True\nTrue True True True True True\nno scipy.odr\n",
    );
  }, 240_000);

  it.skipIf(!sitePackage("sklearn"))("scikit-learn fits and predicts with a linear model, a forest, boosted trees and a pipeline; joblib runs threads and processes", async () => {
    const out = await python("sk", `
import os, time
def pid(i): return os.getpid()
def main():
    t = time.perf_counter()
    import sklearn
    took = time.perf_counter() - t
    import numpy as np, joblib, threadpoolctl
    from sklearn.linear_model import LogisticRegression, LinearRegression
    from sklearn.ensemble import RandomForestClassifier, HistGradientBoostingClassifier
    from sklearn.cluster import KMeans
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    from sklearn.model_selection import cross_val_score
    rng = np.random.default_rng(0)
    X = np.r_[rng.normal(0, 0.5, (40, 2)), rng.normal(3, 0.5, (40, 2))]; y = np.r_[np.zeros(40), np.ones(40)].astype(int)
    print(sklearn.__version__)
    for est in (LogisticRegression(), RandomForestClassifier(n_estimators=10, n_jobs=2, random_state=0), HistGradientBoostingClassifier(max_iter=10), make_pipeline(StandardScaler(), LogisticRegression())):
        print(type(est).__name__, est.fit(X, y).score(X, y), est.predict([[0, 0], [3, 3]]).tolist())
    print(LinearRegression().fit([[0.0], [1], [2]], [1.0, 3, 5]).coef_.round(6).tolist(), sorted(KMeans(2, n_init=2, random_state=0).fit(X).cluster_centers_.sum(1).round().tolist()), cross_val_score(LogisticRegression(), X, y, cv=4).tolist())
    print(threadpoolctl.threadpool_info(), len(set(joblib.Parallel(n_jobs=2, backend="threading")(joblib.delayed(pid)(i) for i in range(4)))), len(set(joblib.Parallel(n_jobs=2, backend="loky")(joblib.delayed(pid)(i) for i in range(4))) - {os.getpid()}) > 0)
    print(f"info import sklearn took {took * 1000:.0f} ms")
if __name__ == "__main__": main()
`);
    expect(out).toBe(
      "1.10.0\nLogisticRegression 1.0 [0, 1]\nRandomForestClassifier 1.0 [0, 1]\nHistGradientBoostingClassifier 1.0 [0, 1]\nPipeline 1.0 [0, 1]\n[2.0] [0.0, 6.0] [1.0, 1.0, 1.0, 1.0]\n[] 1 True\n",
    );
  }, 240_000);
});
