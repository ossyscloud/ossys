#!/usr/bin/env bash
# IPython for /bin/python, with what it needs: all pure Python, their wheels unpacked as pip would into
# /usr/lib/python3.14/site-packages, each with its licence in its dist-info directory and a SOURCE note.
# Nothing is compiled but the .pyc files, made as the standard library's are. It is what !Notebook's kernel
# runs cells with (packages/apps/Programming/!Notebook/kernel.py), and `ipython` in a terminal
# (/usr/bin/ipython, written here: a wheel's entry point as pip would have made it).
#
#   IPython, traitlets, matplotlib-inline, ipython-pygments-lexers, prompt_toolkit   BSD-3-Clause
#   Pygments, decorator                                                               BSD-2-Clause
#   stack_data, executing, pure_eval, wcwidth, jedi, parso                            MIT
#   asttokens                                                                         Apache-2.0
#   pexpect, ptyprocess                                                               ISC
#
# jedi and parso are what IPython completes with where the session's own names and objects do not say (the
# methods of what a call returns, a module not yet imported): IPython imports them at the first completion, never
# at its start. jedi's type stubs for the standard library (typeshed's, Apache-2.0, in jedi/third_party/typeshed
# with their licence) are kept, as jedi reads them. Its stubs for 198 packages that are not Python's own, and for
# Django (10 MiB of its 15), are left out, as every other package's stubs are: jedi then reads such a package's
# own source, where it is installed.
#
# Left out: their tests; psutil (compiled; IPython asks it only which terminal it is in, to draw pictures in
# kitty's).
#
# Python's recipe empties /usr/lib/python3.14 when it builds: the packages are kept in
# .cache/ports/ipython-stage and copied in at every run.
source "$(dirname "$0")/../lib.sh"

pypi=https://files.pythonhosted.org/packages
wheels=(
  "$pypi/06/1f/e56e6060d8607af0ef806d026914dd8e9ba77c8abd633eef94ce6d9eb529/ipython-9.19.1-py3-none-any.whl 06158707d8bb83f0bb0f03cc358de185dcf2fe99187bbce03e9971c22616a7c5"
  "$pypi/ad/66/0d785f0bc5e4315a96c989bb476d0fc07ea4f85132550c7b156ca2035d52/traitlets-5.16.1-py3-none-any.whl f775618166caa0396c8e337099240f2bd3e5e917d203b2e6fbe21a58d3cb1f6b"
  "$pypi/1e/69/7571ad1e4f4bc84a53d917d18e4cf0b75c2c71b2ee5baeb44637a91c47f6/pygments-2.21.1-py3-none-any.whl 25abec17e464ad42ce80606a0f2f9d9097c59868e168ec41f28620c1d74f15e6"
  "$pypi/f1/7b/ce1eafaf1a76852e2ec9b22edecf1daa58175c090266e9f6c64afcd81d91/stack_data-0.6.3-py3-none-any.whl d5558e0c25a4cb0853cddad3d77da9891a08cb85dd9f9f91b9f8cd66e511e695"
  "$pypi/4d/dd/8bc67e7d5ffc1d88aa5af511189dfb76dc4e1e5b808fab186146ef2663e5/executing-2.3.0-py3-none-any.whl 736e859c9f8701f11fcf516856f26f562e04776387824b43a35a1dfe21c84122"
  "$pypi/d4/2b/04b8a15f3a1c77bc79ddf5c73875327f34b4fa75982df2b76e45e402d364/asttokens-3.0.2-py3-none-any.whl 9da13157f5b28becde0bd374fc677dcd3c290614264eff096f167c469cd9f933"
  "$pypi/6d/18/83376915176eb058cb86470eb7396388a13350b09a8f233a79303bbcbc5b/pure_eval-0.2.4-py3-none-any.whl 96cae060a313cfaad51bb761278bfb0e62dc0248d9315a81173752dc546cd37a"
  "$pypi/c0/bb/03ad4489fe19a410fe0065bbfb5424d28455eac9115e9cee7a56b6b1ec37/decorator-5.3.2-py3-none-any.whl d3fb2a434ac31e231d14175ecbda823d83f26b7e45270cd7cd4d0350264b79e2"
  "$pypi/41/09/5b161152e2d90f7b87f781c2e1267494aef9c32498df793f73ad0a0a494a/matplotlib_inline-0.2.2-py3-none-any.whl 3c821cf1c209f59fb2d2d64abbf5b23b67bcb2210d663f9918dd851c6da1fcf6"
  "$pypi/af/01/dcd28874ec2754588980cba7d957322b08e1ce916373353fa9a41433a979/ipython_pygments_lexers-1.2.0-py3-none-any.whl 6e3bff09c54a4f39050fcf99b4da5e07442831ba14cd1d1537728adf5222ad1f"
  "$pypi/54/6f/84908cad2d6aa5144abcf7b42709fe4fdb459bc640ec7ac5786e7693dabc/prompt_toolkit-3.0.53-py3-none-any.whl 01c0891d7f9237d5e339f7d3e42cdae80b7534abb1c7c0e3352efba6231492f2"
  "$pypi/d0/fa/11b9b721d6e4026b4552b5f344e1c115b08684bfb42824d790c060434799/wcwidth-0.9.6-py3-none-any.whl a1e564ff7fc57c735e8d798048c2be7ccad6f6e8caa5e2e44979ec56b98aa85c"
  "$pypi/9e/c3/059298687310d527a58bb01f3b1965787ee3b40dce76752eda8b44e9a2c5/pexpect-4.9.0-py2.py3-none-any.whl 7236d1e080e4936be2dc3e326cec0af72acf9212a7e1d060210e70a47e253523"
  "$pypi/22/a6/858897256d0deac81a172289110f31629fc4cee19b6f01283303e18c8db3/ptyprocess-0.7.0-py2.py3-none-any.whl 4b41f3967fce3af57cc7e94b888626c18bf37a083e3651ca8feeb66d492fef35"
  "$pypi/23/e3/9128c281649c71379718df4f3bf56ab9963a328a51ced875182047fb3e92/jedi-0.20.2-py2.py3-none-any.whl cd9f187fc3e25f7ebe0f512b436369db1f9d8b7c242a0b23159a7c0fd012fb1b"
  "$pypi/3f/fc/0a927d03596f10033d4c46170e06428475e2c805dcd374c1ddb605c561cf/parso-0.8.8-py2.py3-none-any.whl 240c5454e1bd2bcde472260640c1bd2ca64ca208f9e774296275fe9ee231b98c"
)
packages="IPython traitlets pygments stack_data executing asttokens pure_eval decorator matplotlib_inline ipython_pygments_lexers prompt_toolkit wcwidth pexpect ptyprocess jedi parso"
build_python="$ports/python-host-3.14.10/bin/python3.14"
[ -x "$build_python" ] || { echo "port: ipython needs the build-machine Python: run toolchains/ports/python/build.sh first" >&2; exit 1; }
stage="$ports/ipython-stage"
site="$out/usr/lib/python3.14/site-packages"

install_stage() {
  mkdir -p "$site" "$out/usr/bin"
  local d
  for d in "$stage"/*; do rm -rf "${site:?}/$(basename "$d")"; cp -a "$d" "$site/"; done
  # The command, as pip makes one from the wheel's entry point (ipython = IPython:start_ipython).
  printf '#!/bin/python\nimport sys\nfrom IPython import start_ipython\nif __name__ == "__main__":\n    sys.exit(start_ipython())\n' > "$out/usr/bin/ipython"
  chmod 755 "$out/usr/bin/ipython"
}
up_to_date ipython || true
if [ "$(cat "$ports/.ipython.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/IPython" ]; then install_stage; exit 0; fi

rm -rf "$stage"; mkdir -p "$stage"
for w in "${wheels[@]}"; do
  read -r url sha <<< "$w"
  file="$(fetch_file "$url" "$sha")"
  python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$file" "$stage"
  dist="$(ls -d "$stage/$(basename "$url" | cut -d- -f1-2)".dist-info)"
  echo ossys > "$dist/INSTALLER"
  # (entry_points.txt stays: matplotlib finds the inline backend, and Pygments IPython's lexers, by their entry points.)
  rm -f "$dist/RECORD"
  printf 'Installed from its wheel\n  %s\n  sha256 %s\nby OSSys'"'"'s recipe toolchains/ports/ipython/build.sh, unchanged but for its tests, which are left out.\n' "$url" "$sha" > "$dist/SOURCE"
done
rm -rf "$stage/jedi/third_party/typeshed/stubs" "$stage/jedi/third_party/django-stubs"
printf 'Also left out: its type stubs for packages that are not Python'"'"'s own (third_party/typeshed/stubs) and for Django (third_party/django-stubs).\n' >> "$stage"/jedi-*.dist-info/SOURCE
# (A wheel's .data directory holds what goes outside site-packages: ipython's manual page.)
rm -rf "$stage"/*.data
# (IPython.testing stays: IPython itself imports it.)
find "$stage" -depth -type d -name tests -exec rm -rf {} +
# (jedi's own stubs are what it reads the standard library's types from.)
find "$stage" -name '*.pyi' -not -path "$stage/jedi/third_party/*" -delete
for d in $packages; do
  [ -d "$stage/$d" ] || { echo "port: ipython: no package $d in the wheels" >&2; exit 1; }
  quietly "$ports/ipython-compile-$d.log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d "/usr/lib/python3.14/site-packages/$d" "$stage/$d"
done
install_stage
mark_built ipython
echo "port: ipython 9.19.1 with traitlets, Pygments, prompt_toolkit, jedi and the rest ($(du -sk "$stage" | cut -f1) KiB)"
