# Unpacks the parts of the llvm-project source tarball the port needs, leaving out tests, unit
# tests, docs and benchmarks. (LLVM needs libc/ for shared headers; lld needs libunwind/include for
# a Mach-O header.)  extract.py <tarball> <dir>
import sys, tarfile, re
src, dest = sys.argv[1], sys.argv[2]
keep = ("llvm", "clang", "lld", "cmake", "third-party", "libc", "libunwind", "flang", "mlir", "flang-rt")
skip = re.compile(r"/(test|unittests|docs|benchmarks)(/|$)")
with tarfile.open(src, "r:xz") as t:
    def members():
        for m in t:
            parts = m.name.split("/")
            if len(parts) < 2 or parts[1] not in keep: continue
            if skip.search("/" + "/".join(parts[2:])): continue
            yield m
    t.extractall(dest, members=members(), filter="data")
