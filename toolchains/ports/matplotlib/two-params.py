"""two-params.py <dir>: gives each one-parameter METH_NOARGS method and getter in <dir>/*.cpp the
second parameter Python calls it with (PyObject*, unused).

Python calls a METH_NOARGS method as meth(self, NULL) and a getter as get(self, closure). A function
defined with only `self` is harmless on other machines; on WebAssembly an indirect call checks the
function's type, and such a call traps ("function signature mismatch"). kiwisolver's are so.
"""
import pathlib
import re
import sys

files = sorted(pathlib.Path(sys.argv[1]).glob("*.cpp"))
text = {f: f.read_text() for f in files}
names = set()
for t in text.values():
    names |= set(re.findall(r"\(\s*PyCFunction\s*\)\s*(\w+)\s*,\s*METH_NOARGS", t))
    names |= set(re.findall(r"\(\s*getter\s*\)\s*(\w+)\s*,", t))
done = set()
pattern = re.compile(r"^(%s)\(\s*(\w+\s*\*\s*self)\s*\)" % "|".join(sorted(names)), re.M)
for f, t in text.items():
    changed = pattern.sub(lambda m: (done.add(m.group(1)), f"{m.group(1)}( {m.group(2)}, PyObject* )")[1], t)
    if changed != t:
        f.write_text(changed)
# (A name not found with one parameter is already defined with two.)
print(f"two-params: {len(done)} of {len(names)} methods and getters given a second parameter")
