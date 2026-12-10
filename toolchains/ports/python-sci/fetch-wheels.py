#!/usr/bin/env python3
"""Fetches Pyodide's index and the packages the scientific Python's tests use into .cache/pyodide
(packages/personalities/test/python-sci.test.ts skips what is not there). Needs the internet; not
part of `pnpm check`. Run:

    python3 toolchains/ports/python-sci/fetch-wheels.py [package ...]

The index is the one /bin/python-sci's sci-install uses (packages/python/ossys/pyodide.py)."""
import hashlib
import importlib.util
import os
import sys
import urllib.request

repo = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
spec = importlib.util.spec_from_file_location("pyodide_index", os.path.join(repo, "packages", "python", "ossys", "pyodide.py"))
pyodide = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pyodide)

names = sys.argv[1:] or ["numpy", "kiwisolver", "contourpy", "pandas", "matplotlib", "scipy"]
cache = os.path.join(repo, ".cache", "pyodide")
os.makedirs(cache, exist_ok=True)
lock = os.path.join(cache, "pyodide-lock.json")
if not os.path.exists(lock):
    urllib.request.urlretrieve(pyodide.DEFAULT_INDEX + "pyodide-lock.json", lock)
index = pyodide.Index(cache)
for name in index.closure(names):
    p = index.packages[name]
    path = os.path.join(cache, p["file_name"])
    if not os.path.exists(path):
        urllib.request.urlretrieve(pyodide.DEFAULT_INDEX + p["file_name"], path + ".part")
        os.replace(path + ".part", path)
    with open(path, "rb") as f:
        if hashlib.sha256(f.read()).hexdigest() != p["sha256"]:
            os.remove(path)
            sys.exit(f"fetch-wheels: {p['file_name']} does not match the index; removed")
    print(f"{p['name']} {p['version']}: {os.path.getsize(path) // 1024} KiB")
