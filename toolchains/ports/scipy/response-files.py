#!/usr/bin/env python3
"""response-files.py <stand-in>...: teaches numpy/xenv.sh's compiler stand-ins (bin/cc, bin/c++) response files.

Meson gives a long link line as a response file (@file). The stand-ins look at their arguments (to drop
what wasm-ld does not know, and to add -dynamic to a -shared link), so they are given the file's
arguments in its place, one a line as xargs reads them. Used by the scipy and scikit-learn recipes.
"""
import sys

OLD = 'args=() dyn=()\nfor a in "$@"; do\n'
NEW = """args=() dyn=() all=()
for a in "$@"; do
  case "$a" in @*) while IFS= read -r line; do all+=("$line"); done < <(xargs -n1 printf '%s\\n' < "${a#@}") ;; *) all+=("$a") ;; esac
done
for a in "${all[@]}"; do
"""
for path in sys.argv[1:]:
    text = open(path).read()
    if OLD not in text:
        sys.exit(f"response-files.py: {path} is not numpy/xenv.sh's stand-in as this knows it")
    open(path, "w").write(text.replace(OLD, NEW))
