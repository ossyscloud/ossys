#!/usr/bin/env bash
# QuickJS-ng 0.18.0, installed as /bin/qjs: the JavaScript engine that TypeScript applications
# run on, as ordinary confined processes. Licence: MIT.
#
# Built without threads and statically, as one program: the engine, its std and os modules, the
# prompt (upstream's gen/repl.c), and OSSys's own part, packages/quickjs: native.c (the module
# "ossys:native", which makes interface calls, and the loader for the library) and lib/*.ts (the
# modules "ossys", "ossys/abi" and "ossys/wimp"). The library is turned into JavaScript (types
# taken out, tools/strip.ts) and then into QuickJS bytecode by qjsc, which is built first from
# the same source with the host's compiler (once, into .cache/ports/quickjs-host-0.18.0; it is
# not part of the image): bytecode is only good for the version of the engine that made it.
#
# Two lines of qjs.c are changed: each new context gets "ossys:native", and the module loader
# is ours (the library's modules, then files as upstream loads them).
source "$(dirname "$0")/../lib.sh"
lib="$repo/packages/quickjs"
up_to_date quickjs "$lib/native.c" "$lib/tools/strip.ts" "$lib"/lib/*.ts && exit 0

version=0.18.0
src="$(fetch https://github.com/quickjs-ng/quickjs/archive/refs/tags/v$version.tar.gz 28bcd89aa3683fd2a946537e5ce3f11cc46b5cbf3383c7561aaef3df5ff9f1dd)"
engine=(quickjs.c dtoa.c libregexp.c libunicode.c quickjs-libc.c)
qjsc="$ports/quickjs-host-$version/qjsc"
if [ ! -x "$qjsc" ]; then
  mkdir -p "$(dirname "$qjsc")"
  (cd "$src" && quietly host.log gcc -O2 -w -D_GNU_SOURCE -DQJS_BUILD_LIBC -o "$qjsc" qjsc.c "${engine[@]}" -lm -lpthread -ldl)
fi
cd "$src"

# The library: lib/*.ts as JavaScript, then as bytecode in C arrays. Each module is compiled by
# itself; the ones it imports are only named (-M), and found when it runs.
mkdir -p ossys-lib
for name in abi ossys wimp templates toolbox; do
  node "$lib/tools/strip.ts" "$lib/lib/$name.ts" "ossys-lib/$name.js"
  module="ossys/$name"; [ "$name" = ossys ] && module=ossys
  (cd ossys-lib && quietly "../lib-$name.log" "$qjsc" -m -s -M ossys:native,native -M ossys,ossys -M ossys/abi,abi -M ossys/wimp,wimp -M ossys/templates,templates -M ossys/toolbox,toolbox \
     -n "$module" -N "ossys_lib_$name" -o "../lib-$name.c" "$name.js")
done

sed -i 's|^    js_init_module_bjson(ctx, "qjs:bjson");$|&\n    { extern void ossys_qjs_init(JSContext *ctx); ossys_qjs_init(ctx); }|' qjs.c
sed -i 's|JS_SetModuleLoaderFunc2(rt, NULL, js_module_loader, js_module_check_attributes, NULL);|{ extern JSModuleLoaderFunc2 ossys_module_loader; JS_SetModuleLoaderFunc2(rt, NULL, ossys_module_loader, js_module_check_attributes, NULL); }|' qjs.c
grep -q ossys_qjs_init qjs.c && grep -q ossys_module_loader qjs.c || { echo "port: quickjs: qjs.c is not as expected" >&2; exit 1; }

quietly build.log "$CC" ${QJS_OPT:--O2} -w -D_GNU_SOURCE -DQJS_BUILD_LIBC -I. -Wl,--strip-all -o "$out/bin/qjs" \
  qjs.c "${engine[@]}" gen/repl.c gen/standalone.c "$lib/native.c" lib-abi.c lib-ossys.c lib-wimp.c lib-templates.c lib-toolbox.c -lm
mark_built quickjs
echo "port: quickjs $version"
