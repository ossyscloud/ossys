"""mpif.h for OSSys: MPICH's, with an interface for each routine that takes a buffer of any type.

  mpif.py <mpif.h> <mpi_base.f90>   prints it

Fortran hands a CHARACTER argument's length on, after the others, to a routine it knows nothing of, and MPICH's do not
take one. Elsewhere nobody notices; WebAssembly checks a call's arguments, and MPI_BCAST of a string would end the
program. With an interface the compiler knows better. Every argument is said to be of any type, kind and rank, so that
what old programs pass is still let through. In both of Fortran's source forms: columns 7 to 72, no continuation.
"""
import re
import sys

out = [open(sys.argv[1]).read().rstrip("\n"), "!", "!      OSSys: the routines that take a buffer of any type.", "!", "       INTERFACE"]
# (Not those it declares already: the functions MPI itself has for a user's to be.)
external = set(re.findall(r"MPI_\w+", " ".join(re.findall(r"^ *EXTERNAL (.*)", out[0], re.M))))
made = 0
for name, args, body in re.findall(r"^ *INTERFACE (MPI_\w+)\n *SUBROUTINE \1\((.*?)\)\n(.*?) *END SUBROUTINE", open(sys.argv[2]).read(), re.S | re.M):
    if "IGNORE_TKR" not in body or name.upper() in external:
        continue
    names = [a.strip() for a in args.replace("&", "").split(",")]
    text = [a for a in names if re.search(rf"CHARACTER.*:: {a}\b", body)]
    short = dict(zip(names, "abcdefghijklmnopqrstuvwxyz"))
    other = [short[a] for a in names if a not in text]
    out.append(f"       SUBROUTINE {name}({','.join(short.values())})")
    out.append(f"!DIR$ IGNORE_TKR {','.join(other)}")
    out += [f"       CHARACTER*(*) {short[a]}" for a in text]
    out += [f"       INTEGER {','.join(a + '(*)' for a in other[i:i + 8])}" for i in range(0, len(other), 8)]
    out.append("       END SUBROUTINE")
    made += 1
out.append("       END INTERFACE")
long = [line for line in out[1:] if len(line) > 72]
if long or made < 100:
    sys.exit(f"mpif.py: {made} interfaces, lines too long: {long}")
print("\n".join(out))
