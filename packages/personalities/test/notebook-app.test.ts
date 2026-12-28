// !Notebook's mechanism (packages/apps/Programming/!Notebook: nblib.py and kernel.py), run by Python on the whole stack in
// Node: notebooks read and written as nbformat 4 has them, what comes out of a notebook escaped on its way to a page, and
// the kernel (IPython in /bin/python, toolchains/ports/ipython) over its two pipes.
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { pythonBuilt, pythonFiles, pythonLib, pythonOut } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const site = (name: string) => existsSync(new URL(`${pythonLib}/site-packages/${name}/`, pythonOut));
const ready = pythonBuilt && site("IPython");
const APP = "apps/Programming/!Notebook";

let s: Stack;

beforeAll(async () => {
  if (!ready) return;
  const files = pythonFiles({}, { ipython: true });
  for (const name of ["nblib.py", "kernel.py"]) files[`${APP}/${name}`] = new URL(`../../${APP}/${name}`, import.meta.url);
  s = await bootStack(files);
}, 120_000);

async function python(script: string, timeout = 240_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`import sys\nsys.path.insert(0, "/${APP}")\nimport nblib as n\n${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", timeout);
}

// A notebook as Jupyter's own nbformat 5.11.1 wrote it (v4.writes: a markdown cell, a code cell with a stream, a result
// with HTML, a picture with JSON beside it, an error with colour codes, text that is not ASCII, a raw cell).
const WRITTEN = String.raw`{
 "cells": [
  {
   "cell_type": "markdown",
   "id": "f9b41f31",
   "metadata": {},
   "source": [
    "# Title\n",
    "\n",
    "Text with *emphasis*."
   ]
  },
  {
   "cell_type": "code",
   "execution_count": 1,
   "id": "2889142f",
   "metadata": {},
   "outputs": [
    {
     "name": "stdout",
     "output_type": "stream",
     "text": [
      "one\n",
      "two\n"
     ]
    },
    {
     "data": {
      "text/html": [
       "<table>\n",
       "<tr><td>1</td></tr>\n",
       "</table>"
      ],
      "text/plain": [
       "   a\n",
       "0  1\n",
       "1  2"
      ]
     },
     "execution_count": 1,
     "metadata": {},
     "output_type": "execute_result"
    },
    {
     "data": {
      "application/json": {
       "k": [
        1,
        2.5,
        null
       ]
      },
      "image/png": "iVBORw0KGgo=\n",
      "text/plain": [
       "<Figure>"
      ]
     },
     "metadata": {
      "image/png": {
       "width": 10
      }
     },
     "output_type": "display_data"
    },
    {
     "ename": "ZeroDivisionError",
     "evalue": "division by zero",
     "output_type": "error",
     "traceback": [
      "\u001b[31mZeroDivisionError\u001b[0m: division by zero"
     ]
    }
   ],
   "source": [
    "import pandas as pd\n",
    "df = pd.DataFrame({'a': [1, 2]})\n",
    "df"
   ]
  },
  {
   "cell_type": "code",
   "execution_count": null,
   "id": "da1fa7ef",
   "metadata": {},
   "outputs": [],
   "source": [
    "print('é ✓')"
   ]
  },
  {
   "cell_type": "raw",
   "id": "739e135f",
   "metadata": {},
   "source": [
    "raw"
   ]
  }
 ],
 "metadata": {
  "kernelspec": {
   "display_name": "Python 3 (ipykernel)",
   "language": "python",
   "name": "python3"
  },
  "language_info": {
   "name": "python",
   "version": "3.14.10"
  }
 },
 "nbformat": 4,
 "nbformat_minor": 5
}
`;

// A notebook from someone else: every output and cell tries to run script or fetch something.
const HOSTILE = {
  cells: [
    { cell_type: "markdown", metadata: {}, source: ["# <script>alert(1)</script>\n", "[x](javascript:alert(2)) ![p](https://evil.example/p.png) <img src=x onerror=alert(3)> [ok](https://example.org/a)"] },
    {
      cell_type: "code", execution_count: 1, metadata: {}, source: ["print('</pre><script>alert(4)</script>')"],
      outputs: [
        { output_type: "stream", name: "stdout", text: ["</pre><script>alert(5)</script>\u001b[31mred\u001b[0m\n"] },
        {
          output_type: "execute_result", execution_count: 1, metadata: {},
          data: {
            "text/html": ["<style>@import url(https://evil.example/s.css);</style><script src=https://evil.example/x.js></script>",
              "<table onmouseover=alert(6) style=\"background:url(https://evil.example/b.png)\"><tr><td colspan=2 onclick=alert(7)><a href=\"javascript:alert(8)\">cell</a>",
              "<img src=\"https://evil.example/track.gif\"><img src=\"data:image/svg+xml;base64,PHN2Zz4=\"><img src=\"data:image/png;base64,iVBORw0KGgo=\" onerror=alert(9)>",
              "<iframe src=https://evil.example></iframe><svg onload=alert(10)><script>alert(11)</script></svg><form action=https://evil.example><input name=q></form>",
              "<meta http-equiv=refresh content=\"0;url=https://evil.example\"><link rel=stylesheet href=https://evil.example/s.css><object data=x></object><base href=https://evil.example>"],
            "text/plain": ["plain"],
          },
        },
        { output_type: "display_data", metadata: {}, data: { "application/javascript": ["alert(12)"], "text/plain": ["<IPython.core.display.Javascript object>"] } },
        { output_type: "display_data", metadata: {}, data: { "text/html": ["<script>alert(13)</script>"], "text/plain": ["only script"] } },
        { output_type: "display_data", metadata: { "image/png": { width: "1 onload=alert(14)" } }, data: { "image/png": "iVBORw0KGgo=\" onerror=\"alert(15)" } },
        { output_type: "display_data", metadata: {}, data: { "image/svg+xml": ["<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(16)</script><image href=\"https://evil.example/i.png\"/></svg>"] } },
        { output_type: "display_data", metadata: {}, data: { "text/markdown": ["<script>alert(17)</script> **b**"] } },
        { output_type: "error", ename: "<script>alert(18)</script>", evalue: "x", traceback: ["<img src=x onerror=alert(19)>"] },
      ],
    },
  ],
  metadata: {}, nbformat: 4, nbformat_minor: 4,
};

describe.skipIf(!ready)("!Notebook's mechanism", () => {
  it("writes a notebook nbformat wrote back byte for byte, makes valid ones of its own, and says why a file is not one", async () => {
    expect(await python(String.raw`
import json
written = ${JSON.stringify(WRITTEN)}
nb = n.load(written)
print(n.dump(nb) == written, n.check(nb), [c["cell_type"] for c in nb["cells"]], repr(n.text_of(nb["cells"][2]["source"])))
new = n.new_notebook()
cell = new["cells"][0]
cell["source"] = n.lines_of("1+1\nprint(2)")
state = {}
n.add_output(cell, "stream", {"name": "stdout", "text": "2"}, state)
n.add_output(cell, "stream", {"name": "stdout", "text": "\n3\n"}, state)
n.add_output(cell, "execute_result", {"execution_count": 1, "data": {"text/plain": "2", "text/html": "<b>2</b>\n<i>x</i>", "image/png": "iVBORw0KGgo="}, "metadata": {}}, state)
n.add_output(cell, "display_data", {"data": {"text/plain": "old"}, "metadata": {}, "transient": {"display_id": "d"}}, state)
n.add_output(cell, "update_display_data", {"data": {"text/plain": "new"}, "metadata": {}, "transient": {"display_id": "d"}}, state)
print(json.dumps(cell["outputs"], sort_keys=True))
n.add_output(cell, "clear_output", {"wait": True}, state)
print(len(cell["outputs"]))
n.add_output(cell, "error", {"ename": "E", "evalue": "v", "traceback": ["t"]}, state)
print(n.check(new), n.load(n.dump(new)) == new, [o["output_type"] for o in cell["outputs"]], len(cell["id"]), "id" in n.new_cell("code", "", False))
n.write("/tmp/new.ipynb", new)
print(open("/tmp/new.ipynb", encoding="utf-8").read() == n.dump(new), n.dump(new).endswith('"nbformat_minor": 5\n}\n'))
for bad in ("{", "[1]", '{"nbformat": 3, "worksheets": []}', '{"nbformat": 5}', '{"nbformat": 4, "nbformat_minor": 5, "metadata": {}, "cells": [{"cell_type": "code", "metadata": {}, "source": 3}]}'):
    try:
        n.load(bad)
    except n.NotebookError as e:
        print(str(e)[:50])
print(n.check(n.load("")), len(n.load("\n")["cells"]))
`)).toBe(`True [] ['markdown', 'code', 'code', 'raw'] "print('é ✓')"
[{"name": "stdout", "output_type": "stream", "text": ["2\\n", "3\\n"]}, {"data": {"image/png": "iVBORw0KGgo=", "text/html": ["<b>2</b>\\n", "<i>x</i>"], "text/plain": ["2"]}, "execution_count": 1, "metadata": {}, "output_type": "execute_result"}, {"data": {"text/plain": ["new"]}, "metadata": {}, "output_type": "display_data"}]
3
[] True ['error'] 8 False
True True
it is not a notebook (not JSON: Expecting property
it is not a notebook
it is in the notebook format 3, older than this re
it is in a notebook format (5) newer than this rea
it is not a valid notebook: cell 1 lacks its sourc
[] 1
`);
  }, 240_000);

  it("shows a hostile notebook with nothing in it that runs or fetches", async () => {
    expect(await python(String.raw`
import json, re
nb = n.load(${JSON.stringify(JSON.stringify(HOSTILE))})
links = n.Links()
page = n.render(nb, [1, 2], links)
tags = sorted(set(re.findall(r"<([a-z0-9]+)", page)))
print(tags)
# Every attribute the page has, by element: only the page's own ids and numbered links, a cell's span, and pictures that are data.
attrs = sorted(set(re.sub(r'"[^"]*"', '"..."', a) for a in re.findall(r"<[a-z0-9]+ ([^>]+)>", page)))
print(attrs)
print(sorted(set(re.findall(r'href="([^"]*)"', page))), links.urls)
print(sorted(set(s[:22] for s in re.findall(r'src="([^"]*)"', page))))
# (Pictures apart, whose base64 may spell anything.)
text = re.sub(r'src="data:[^"]*"', "", page)
print([w for w in ("<script", "<style", "<iframe", "<svg", "<form", "<input", "<meta", "<link", "<object", "<base", "javascript:alert(8)") if w in text])
print("evil.example" in text, "&lt;script&gt;alert(5)" in text, "\x1b" in page)
print(n.clean_html("<script>alert(1)</script>") == "", n.clean_html("<p>a<td>b</p></td><b>c"), n.clean_html("<b><svg><b>x</b></svg>y</b>"), n.clean_html("<img src='data:image/png;base64,AAAA' width=5 height=x>"))
print(n.link_of("/nbapp/33"), n.link_of("/nbapp/u0"), n.link_of("/nbapp/../etc/passwd"), n.link_of("https://evil.example/"), n.link_of("/nbapp/15"))
big = n.new_notebook(); big["cells"] = [n.new_cell("code", f"c{i}") for i in range(40)]
for c in big["cells"]:
    c["outputs"] = [{"output_type": "display_data", "metadata": {}, "data": {"image/png": "A" * 60_000}}, {"output_type": "stream", "name": "stdout", "text": ["x" * 100 + "\n"] * 3000}]
page = n.render(big, list(range(1, 41)), recent=[40])
print(len(page.encode()) <= n.LIMIT, page.count("<img"), "<img" in page[page.index('id="c40"'):], "more lines are in the notebook" in page, "is in the notebook and not shown" in page)
`)).toBe(`['a', 'b', 'del', 'div', 'h1', 'hr', 'img', 'p', 'pre', 'small', 'strong', 'table', 'td', 'tr']
['colspan="..."', 'href="..."', 'id="..."', 'src="..." alt="..."']
['17', '2', '3', '32', '33', 'u0'] ['https://example.org/a']
['data:image/png;base64,', 'data:image/svg+xml;bas']
[]
False True False
True <p>a<td>b</td></p><b>c</b> <b>y</b> <img src="data:image/png;base64,AAAA" alt="" width="5">
('edit', 2) ('url', 0) None None None
True 11 True True True
`);
  }, 240_000);

  it.skipIf(!site("matplotlib"))("draws mathematics as pictures, at the screen's density, each once; what mathtext cannot read stays its source; a cell being edited has its editor's place", async () => {
    const out = await python(String.raw`
import base64, os, re, shutil, struct, sys, time
shutil.rmtree("/tmp/formulas", ignore_errors=True)
t = time.monotonic()
f = n.Formulas(size=14, density=2.0, cache="/tmp/formulas")
page = n.markdown(r"Euler: $e^{i\pi} + 1 = 0$, a price of $5 and $6, and $\begin{matrix}1\end{matrix}$." + "\n\n" + r"$$\frac{a}{b}$$", None, f)
first = (time.monotonic() - t) * 1000
imgs = re.findall(r'<img src="data:image/png;base64,([^"]+)" alt="([^"]*)" width="(\d+)" height="(\d+)">', page)
png = base64.b64decode(imgs[0][0])
across, down = struct.unpack(">II", png[16:24])
print(len(imgs), [i[1] for i in imgs], png[:4], (across, down) == (2 * int(imgs[0][2]), 2 * int(imgs[0][3])), 60 < int(imgs[0][2]) < 160, 10 < int(imgs[0][3]) < 30)
print("a price of $5 and $6" in page, page.count("<p>") == 2, r"$\begin{matrix}1\end{matrix}$" in page, sorted(len(name) for name in os.listdir("/tmp/formulas")))
# Drawn once: again from what is kept, and by another Formulas from the files; at another density, another picture.
t = time.monotonic(); again = f.shown(r"$e^{i\pi} + 1 = 0$"); kept = (time.monotonic() - t) * 1000
t = time.monotonic(); filed = n.Formulas(size=14, density=2.0, cache="/tmp/formulas").shown(r"$e^{i\pi} + 1 = 0$"); from_file = (time.monotonic() - t) * 1000
t = time.monotonic(); other = n.Formulas(size=14, density=1.0).shown(r"$e^{i\pi} + 1 = 0$"); second = (time.monotonic() - t) * 1000
print(again == filed, imgs[0][0] in again, other != again and other.startswith("<img "))
print(f"info the first formula (matplotlib imported, its fonts read) {first:.0f} ms; another drawn {second:.0f} ms; one kept {kept:.2f} ms; one from the cache's file {from_file:.1f} ms")
# A text/latex output is its picture (SymPy's, IPython.display.Math's), and with no Formulas, or where it cannot be drawn, its text.
out = {"output_type": "execute_result", "execution_count": 1, "metadata": {}, "data": {"text/latex": "$\\displaystyle x^{2}$", "text/plain": "x**2"}}
cell = dict(n.new_cell("code", "x**2"), outputs=[out])
with_, without = n.render({"cells": [cell]}, [1], formulas=f), n.render({"cells": [cell]}, [1])
print('<p><img src="data:image/png' in with_, "x**2</pre>" in with_.split("Out [1]")[1], "<img" in without, "x**2</pre>" in without.split("Out [1]")[1])
# By a thread, for a window: the source until the picture has come, then the picture.
g = n.Formulas(size=14, density=1.0, wait=False)
before = n.markdown(r"$\sqrt{2}$", None, g)
while g.pending(): time.sleep(0.01)
print(before, g.fresh, n.markdown(r"$\sqrt{2}$", None, g).startswith('<p><img src="data:image/png;base64,'))
# The cell being edited: its source in an element of the application's own id, where the window's editor stands.
page = n.render({"cells": [n.new_cell("code", "a < 1"), n.new_cell("markdown", "# T")]}, [1, 2], selected=2)
print(re.findall(r'<pre[^>]*>[^<]*</pre>', page), n.editor_id(2))
`, 600_000);
    console.log(out.split("\n").find((l) => l.startsWith("info ")));
    expect(out.split("\n").filter((l) => !l.startsWith("info ")).join("\n")).toBe(`2 ['$e^{i\\\\pi} + 1 = 0$', '$$\\\\frac{a}{b}$$'] b'\\x89PNG' True True True
True True True [68, 68]
True True True
True False False True
<p>$\\sqrt{2}$</p> True True
['<pre>a &lt; 1</pre>', '<pre id="e2"># T</pre>'] e2
`);
  }, 600_000);

  it.skipIf(!site("pandas") || !site("matplotlib"))("runs cells in a kernel: a value, printing, a table, a figure, an error, an interrupt, a restart", async () => {
    const out = await python(String.raw`
import base64, json, time
def start():
    k = n.Kernel("/tmp")
    banner = ""
    while True:
        m = k.get(120)
        if m["msg_type"] == "kernel_info_reply": banner = m["content"]["banner"]
        if m["msg_type"] == "dead": raise SystemExit(f"the kernel died: {m}")
        if m["msg_type"] == "status" and m["content"]["execution_state"] == "idle": return k, banner
def run(k, code, interrupt=None):
    cell, state, kinds, t = n.new_cell("code", code), {}, [], time.monotonic()
    request = k.execute(code)
    while True:
        m = k.get(1 if interrupt else 240)
        if m is None:
            if time.monotonic() - t > interrupt: k.interrupt(); interrupt = 1e9
            continue
        if m["msg_type"] == "dead": raise SystemExit(f"the kernel died: {m}")
        if m["msg_type"] == "execute_reply" and m["parent"] == request:
            cell["execution_count"] = m["content"]["execution_count"]
            return cell, m["content"]["status"], kinds, (time.monotonic() - t) * 1000
        kinds.append(m["msg_type"] if m["msg_type"] != "status" else m["content"]["execution_state"])
        n.add_output(cell, m["msg_type"], m["content"], state)
k, banner = start()
print(banner.startswith("Python 3.") and "IPython 9." in banner)
cell, status, kinds, _ = run(k, "x = 20\nprint('printed'); import sys; print('to stderr', file=sys.stderr)\nx + 1")
print(status, cell["execution_count"], kinds, json.dumps(cell["outputs"], sort_keys=True))
took = sorted(run(k, "1+1")[3] for _ in range(5))
print(f"info a cell's round trip (1+1), the median of five: {took[2]:.1f} ms")
cell, status, _, _ = run(k, "import pandas as pd\npd.DataFrame({'a': [1, 2], 'b': ['<x>', 'y']})")
data = cell["outputs"][0]["data"]
print(status, sorted(data), "<table" in n.text_of(data["text/html"]), n.clean_html(n.text_of(data["text/html"])).replace("\n", "").replace(" ", ""))
cell, status, _, _ = run(k, "import matplotlib.pyplot as plt\nplt.plot([1, 2, 3], [2, 1, 3]);")
png = [o for o in cell["outputs"] if o["output_type"] == "display_data"][0]["data"]["image/png"]
print(status, [o["output_type"] for o in cell["outputs"]], base64.b64decode(png)[:8], '<img src="data:image/png;base64,' in n.render({"cells": [cell]}, [1]))
cell, status, _, _ = run(k, "%timeit -n 5 -r 2 sum(range(50))\n1/0")
print(status, [o["output_type"] for o in cell["outputs"]], cell["outputs"][-1]["ename"], "per loop" in n.text_of(cell["outputs"][0]["text"]), "<del>" in n.render({"cells": [cell]}, [1]), "\x1b[" in "".join(cell["outputs"][-1]["traceback"]))
cell, status, _, took = run(k, "while True: pass", interrupt=1.5)
print(status, cell["outputs"][-1]["ename"], took < 20_000)
cell, status, _, _ = run(k, "import os\nx")
print(status, n.text_of(cell["outputs"][0]["data"]["text/plain"]), cell["execution_count"])
# Completion: of the session's own names, and (jedi's) of what only reading the cell tells, a parameter by its annotation.
import sys
def complete(code):
    t = time.monotonic()
    k.send("complete_request", {"code": code, "cursor_pos": len(code)})
    while (m := k.get(240))["msg_type"] != "complete_reply": pass
    return m["content"]["matches"], m["content"]["cursor_start"], m["content"]["cursor_end"], (time.monotonic() - t) * 1000
cell, _, _, _ = run(k, "import sys; 'jedi' in sys.modules")
first = complete("import os\nos.path.joi")
print(n.text_of(cell["outputs"][0]["data"]["text/plain"]), first[:3], complete("def f(n: int):\n    return n.bit_l")[:3])
later = sorted(complete(code)[3] for code in ["os.path.joi", "x.bit_l", "import js", "os.path.joi", "x.bit_l"])
print(f"info2 completion: the first (jedi imported then) {first[3]:.0f} ms, later ones {later[0]:.0f} to {later[-1]:.0f} ms (median {later[2]:.0f})")
k.stop()
while (m := k.get(10))["msg_type"] != "dead": pass
print(m["msg_type"], k.alive())
k, _ = start()
cell, status, _, _ = run(k, "x")
print(status, cell["execution_count"], cell["outputs"][0]["ename"])
k.stop()
nb = n.new_notebook()
nb["cells"] = [n.new_cell("code", "a = 6"), n.new_cell("markdown", "text"), n.new_cell("code", "a * 7"), n.new_cell("code", "nope"), n.new_cell("code", "'not reached'")]
n.run_all(nb, "/tmp")
print([(c.get("execution_count"), [o["output_type"] for o in c.get("outputs", [])]) for c in nb["cells"]], n.check(nb), nb["metadata"]["language_info"]["name"])
`, 600_000);
    for (const line of out.split("\n").filter((l) => l.startsWith("info"))) console.log(line.replace(/^info2/, "info"));
    expect(out.split("\n").filter((l) => !l.startsWith("info")).join("\n")).toBe(`True
ok 1 ['busy', 'execute_input', 'stream', 'stream', 'execute_result'] [{"name": "stdout", "output_type": "stream", "text": ["printed\\n"]}, {"name": "stderr", "output_type": "stream", "text": ["to stderr\\n"]}, {"data": {"text/plain": ["21"]}, "execution_count": 1, "metadata": {}, "output_type": "execute_result"}]
ok ['text/html', 'text/plain'] True <div><table><thead><tr><th></th><th>a</th><th>b</th></tr></thead><tbody><tr><th>0</th><td>1</td><td>&lt;x&gt;</td></tr><tr><th>1</th><td>2</td><td>y</td></tr></tbody></table></div>
ok ['display_data'] b'\\x89PNG\\r\\n\\x1a\\n' True
error ['stream', 'error'] ZeroDivisionError True True True
error KeyboardInterrupt True
ok 20 11
False (['join'], 18, 21) (['bit_length'], 28, 33)
dead False
error 1 NameError
[(1, []), (None, []), (2, ['execute_result']), (3, ['error']), (None, [])] [] python
`);
  }, 600_000);
});
