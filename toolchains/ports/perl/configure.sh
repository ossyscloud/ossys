#!/usr/bin/env bash
# Writes toolchains/ports/perl/config.sh, Perl's Configure's answers for OSSys, which build.sh builds from. Run by hand,
# after `pnpm image` (it runs Configure's test programs inside OSSys with the `ossys` command, which boots the image),
# and again when a new Perl, the C library or the compiler could change an answer:
#
#   OSSYS_ROOT=$PWD toolchains/ports/perl/configure.sh     (in the dev container)
#
# Perl cross-compiles with Configure's own method (INSTALL, "Cross-compilation"): -Dusecrosscompile builds a miniperl for
# the build machine (host/), which runs every script of the build, and a "target host" runs the programs Configure
# compiles to learn what the target has. Configure knows ssh, rsh and adb to reach one; this is its adb method with
# Cross/run-adb written before it starts (Configure only touches that file): the program is copied into a directory
# of the build machine, as Cross/to-cp does for ssh, and run there inside OSSys by `ossys run`, that directory and
# the source mounted at their own paths. Cross/mkdir's `adb ... mkdir -p` is answered by a shim of that name.
# Two of Configure's checks run ./try directly rather than through $run: for this run only, they are made to use $run
# (Configure itself is not shipped). The answers' paths of this checkout are written as @SRC@, @REPO@ and @WASI@,
# and the build machine's uname and the time as fixed words, so the file does not change with the machine.
source "${OSSYS_ROOT:?the base checkout}/toolchains/ports/lib.sh"
here="$(port perl)"
[ -f "$repo/.cache/img/manifest.json" ] || { echo "perl: configure.sh needs the image (pnpm image)" >&2; exit 1; }
source "$here/version.sh"
src="$(fetch "$perl_url" "$perl_sha")"
cd "$src"
tdir="$src/ossys-target" shim="$src/ossys-shim"
mkdir -p "$tdir" "$shim" Cross
cat > "$shim/adb" <<'EOT'
#!/bin/sh
# Configure's Cross/mkdir for its adb method: adb -p <port> -l <user> <host> "mkdir -p ...".
shift 5; exec sh -c "$*"
EOT
chmod +x "$shim/adb"
export PATH="$shim:$PATH"
cat > Cross/run-adb <<EOT
#!/bin/sh
# Runs a program Configure compiled inside OSSys, in $tdir, as Cross/run-ssh would on a remote machine.
env=''
case "\$1" in -cwd) shift; cwd=\$1; shift ;; esac
case "\$1" in -env) shift; env=\$1; shift ;; esac
[ -n "\$cwd" ] || cwd=$tdir
exe=\$1; shift
$src/Cross/to-cp \$exe
case "\$exe" in /*) ;; *) exe=\$cwd/\$exe ;; esac
envs=''
for e in \$env; do envs="\$envs --env \$e"; done
cd "\$cwd" && exec node $repo/packages/cli/src/main.ts run --mount $tdir:$tdir --mount $src:$src \$envs "\$exe" "\$@"
EOT
chmod +x Cross/run-adb
sed -i 's#try.c 2>/dev/null && ./try; then#try.c 2>/dev/null \&\& $run ./try; then#; s#^if eval $compile && ./try; then#if eval $compile \&\& $run ./try; then#' Configure
sr="$repo/.cache/sysroot"
# Static: no dynamic loading (every extension linked into perl), 64-bit integers, no threads, no manual pages.
quietly configure.log ./Configure -des -Dusecrosscompile -Dtargethost=ossys -Dtargetrun=adb -Dtargetto=cp -Dtargetfrom=cp \
  -Dtargetdir="$tdir" -Dcc="$CC" -Dld="$CC" -Dar="$AR" -Dranlib="$RANLIB" -Dnm="$WASI_SDK_PATH/bin/llvm-nm" -Uusenm \
  -Dosname=linux -Dosvers=6.0 -Dtargetarch=wasm32-linux \
  -Dusrinc="$sr/include" -Dincpth="$sr/include" -Dlibpth="$sr/lib" -Dlocincpth= -Dloclibpth= -Dglibpth="$sr/lib" -Dplibpth= \
  -Uusedl -Duse64bitint -Uusethreads -Dprefix=/usr -Dman1dir=none -Dman3dir=none -Doptimize=-O2 -Accflags=-D_GNU_SOURCE \
  -Dmyhostname=ossys -Dmydomain=.local -Dperladmin=root -Dcf_email=root@localhost -Dcf_by=OSSys
sed -e "s#$src#@SRC@#g" -e "s#$WASI_SDK_PATH#@WASI@#g" -e "s#$repo#@REPO@#g" \
  -e "s#^myuname=.*#myuname='ossys'#" -e "s#^\# Target system .*#\# Target system     : OSSys#" -e "s#^cf_time=.*#cf_time='OSSys'#" config.sh > "$here/config.sh"
echo "perl: wrote $here/config.sh"
