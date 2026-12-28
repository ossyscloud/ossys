// The Python port as the image has it, for the tests that run Python on the stack: /bin/python,
// the standard library in /usr/lib/python3.N, the image's own files there (if any) and the `ossys` package in its site-packages.
//
// OSSYS_PYTHON_OUT names another build's output directory (with bin/python and usr/lib/python3.N)
// in place of .cache/ports/out, to try a new build out before it replaces the one in use.
import { existsSync, readdirSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const pythonOut = process.env.OSSYS_PYTHON_OUT
  ? pathToFileURL(`${process.env.OSSYS_PYTHON_OUT.replace(/\/$/, "")}/`)
  : new URL("../../../.cache/ports/out/", import.meta.url);

/** True if the port is built. */
export const pythonBuilt = existsSync(new URL("bin/python", pythonOut));

/** The standard library's directory in the tree, e.g. "usr/lib/python3.14". */
export const pythonLib = pythonBuilt
  ? `usr/lib/${readdirSync(new URL("usr/lib/", pythonOut)).find((n) => /^python3\.\d+$/.test(n)) ?? "python3"}`
  : "usr/lib/python3";

/** Large optional trees under usr/ that no Python test wants: with them the tests' 1 GiB root fills (LibreOffice alone is over 200 MB). */
const LEFT_OUT = new Set(["usr/libexec/libreoffice", "usr/systems"]);

/** SciPy, scikit-learn and SymPy (about 160 MiB as files): only for the tests that ask (`pythonFiles(files, { sci: true })`). */
const SCI = new Set(["scipy", "sklearn", "sympy", "mpmath"].map((n) => `${pythonLib}/site-packages/${n}`));
let sci = false;
/** IPython and what it needs (about 29 MiB as files, jedi and its stubs for the standard library among them; toolchains/ports/ipython): only for the tests that ask (`pythonFiles(files, { ipython: true })`). */
const IPYTHON = new Set(["IPython", "traitlets", "pygments", "stack_data", "executing", "asttokens", "pure_eval", "decorator", "matplotlib_inline", "ipython_pygments_lexers", "prompt_toolkit", "wcwidth", "pexpect", "ptyprocess", "jedi", "parso"].map((n) => `${pythonLib}/site-packages/${n}`));
let ipython = false;

function tree(dir: URL, prefix: string, files: Record<string, URL>, only: (name: string) => boolean = () => true) {
  for (const name of readdirSync(dir)) {
    if (LEFT_OUT.has(`${prefix}/${name}`) || (!sci && SCI.has(`${prefix}/${name}`)) || (!ipython && IPYTHON.has(`${prefix}/${name}`))) continue;
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) tree(new URL(`${name}/`, dir), `${prefix}/${name}`, files, only);
    else if (only(name)) files[`${prefix}/${name}`] = url;
  }
}

/** Adds the port's files to `files` (paths in the tree to the files to install there) and returns it. */
export function pythonFiles(files: Record<string, URL> = {}, options: { sci?: boolean; ipython?: boolean } = {}): Record<string, URL> {
  files["bin/python"] = new URL("bin/python", pythonOut);
  sci = options.sci === true;
  ipython = options.ipython === true;
  tree(new URL("usr/", pythonOut), "usr", files);
  sci = false;
  ipython = false;
  const image = new URL(`../../image/root/${pythonLib}/`, import.meta.url);
  if (existsSync(image)) tree(image, pythonLib, files);
  tree(new URL("../../python/ossys/", import.meta.url), `${pythonLib}/site-packages/ossys`, files, (n) => n.endsWith(".py"));
  return files;
}
