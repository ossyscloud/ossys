#!/usr/bin/env bash
# npm, Node's package manager, for the Node personality: the release Node 24.11.1 ships (npm 11.6.2,
# Artistic-2.0; its bundled dependencies ISC, MIT, BSD-2/3-Clause, Apache-2.0, BlueOak-1.0.0, CC0-1.0 and CC-BY-3.0,
# nothing GPL). JavaScript only, nothing compiled: it is unpacked as published and staged in .cache/ports/npm/root as
# the image has it (packages/image/src/cli.ts takes it whole):
#   usr/lib/node_modules/npm   the package, less its docs/ (HTML and Markdown), its man pages each gzipped (npm help
#                              finds them so: 205 KB in all, each a blob read only when shown)
#   usr/lib/node_modules/npm/npmrc   npm's "builtin" settings (OSSys's: below)
#   .../npm/bin/ossys-man.cjs  a man of OSSys's own (man.cjs, a Node program: there is no groff), which npm help runs
#                              (npm-help.patch), not installed as /usr/bin/man: that name is Linux's for its group;
#                              npm help-search searches the man pages as the plain text it lays them out in (the
#                              same patch: the Markdown it would search is in docs/, left out)
#   .../node_modules/bin-links  bin-links/lib/launcher.js added (bin-links.patch): where a symbolic link cannot be made
#                              (EPERM: a folder kept in a Dropbox or on the host), a bin is a launcher script of a few
#                              bytes that execs what the link would have led to, and a man page a copy
#   .../node_modules/node-gyp   only its package.json, LICENSE and a bin of OSSys's (node-gyp.js) that says at once
#                              that no native addon can be built here, and fails (3.6 MB less)
#   .../node_modules/ossys-scripts  OSSys's: npm asks before it runs what packages name to be run at their install, and
#                              keeps the answers in ~/.config/npm/ossys-scripts; used by @npmcli/arborist and pacote
#                              (install-scripts.patch)
#   usr/bin/npm, usr/bin/npx   links to bin/npm-cli.js and bin/npx-cli.js, as Node's own installers make them
#   usr/share/doc/npm          its licence, the licences of what it bundles, and SOURCE
# The builtin settings: the global prefix is ~/.npm-global (Node's default, /usr, is the read-only image), whose bin/
# the Env module's PATH names; the cache is /tmp/.npm (thousands of small files: kept out of a /home that is a Dropbox
# or a host folder, where each would be uploaded; with /home in memory both go at a reload anyway); no update
# notifier (a registry request at every run).
source "$(dirname "$0")/../lib.sh"
version=11.6.2
sha=585f95094ee5cb2788ee11d90f2a518a7c9ef6e083fa141d0b63ca3383675a20
root="$ports/npm/root"
up_to_date npm "$(dirname "$0")/man.cjs" "$(dirname "$0")/bin-links.patch" "$(dirname "$0")/npm-help.patch" "$(dirname "$0")/node-gyp.js" "$(dirname "$0")/install-scripts.patch" "$(dirname "$0")"/ossys-scripts/* && [ -f "$root/usr/lib/node_modules/npm/package.json" ] && exit 0

src="$(fetch "https://registry.npmjs.org/npm/-/npm-$version.tgz" "$sha")"
rm -rf "$root" && mkdir -p "$root/usr/lib/node_modules" "$root/usr/bin" "$root/usr/share/doc/npm"
pkg="$root/usr/lib/node_modules/npm"
cp -a "$src" "$pkg"
rm -rf "$pkg/docs" "$pkg"/bin/*.cmd "$pkg"/bin/*.ps1
gzip -9n "$pkg"/man/man*/*
# Where no link can be made (a folder kept in a Dropbox or on the host), bins become launchers and man pages copies.
patch -s -d "$pkg/node_modules/bin-links" -p1 < "$(dirname "$0")/bin-links.patch"
# node-gyp builds native addons, which cannot be loaded here: its bin says so and fails (node-gyp.js), the rest goes.
gyp="$pkg/node_modules/node-gyp"
find "$gyp" -mindepth 1 -maxdepth 1 ! -name package.json ! -name LICENSE ! -name bin -exec rm -rf {} +
install -m 755 "$(dirname "$0")/node-gyp.js" "$gyp/bin/node-gyp.js"
install -m 755 "$(dirname "$0")/man.cjs" "$pkg/bin/ossys-man.cjs"
patch -s -d "$pkg" -p1 < "$(dirname "$0")/npm-help.patch"
# npm asks before it runs the install scripts of packages (ossys-scripts/index.js, ADR 0192).
patch -s -d "$pkg" -p1 < "$(dirname "$0")/install-scripts.patch"
install -D -m 644 -t "$pkg/node_modules/ossys-scripts" "$(dirname "$0")"/ossys-scripts/*
cat > "$pkg/npmrc" <<'EOT'
; OSSys's builtin npm settings (toolchains/ports/npm/build.sh). Yours in ~/.npmrc win.
prefix=${HOME}/.npm-global
cache=/tmp/.npm
update-notifier=false
EOT
ln -s ../lib/node_modules/npm/bin/npm-cli.js "$root/usr/bin/npm"
ln -s ../lib/node_modules/npm/bin/npx-cli.js "$root/usr/bin/npx"
# The licences: npm's own, and each bundled package's (by its name and version).
doc="$root/usr/share/doc/npm"
cp "$pkg/LICENSE" "$doc/LICENSE"
python3 -I - "$pkg/node_modules" "$doc/THIRD-PARTY" <<'PY'
import json, os, sys
top, out = sys.argv[1:]
with open(out, "w") as o:
    for d, dirs, files in sorted(os.walk(top)):
        dirs.sort()
        if "package.json" not in files or os.path.basename(os.path.dirname(d)) not in ("node_modules",) and not os.path.basename(os.path.dirname(os.path.dirname(d))) == "node_modules":
            continue
        meta = json.load(open(os.path.join(d, "package.json")))
        if not meta.get("name"):
            continue
        lic = meta.get("license")
        if isinstance(lic, dict):
            lic = lic.get("type")
        o.write(f"==== {meta['name']} {meta.get('version', '')} ({lic or 'see below'})\n")
        for f in sorted(files):
            if f.upper().startswith(("LICENSE", "LICENCE", "COPYING")):
                o.write(open(os.path.join(d, f), errors="replace").read().rstrip() + "\n")
        o.write("\n")
PY
cat > "$doc/SOURCE" <<EOT
npm $version as published on the npm registry, with four changes (below):
  https://registry.npmjs.org/npm/-/npm-$version.tgz (SHA-256 $sha)
Its source is https://github.com/npm/cli (tag v$version). Left out of OSSys's image: docs/ and bin/'s Windows
scripts; man/'s pages are gzipped. Added: npmrc (OSSys's builtin settings). Changed: node_modules/bin-links, whose bins
become launcher scripts (and man pages copies) where a symbolic link cannot be made (lib/launcher.js, and its use in
lib/link-gently.js and lib/check-bin.js); node_modules/node-gyp, of which only package.json and LICENSE are kept, its
bin/node-gyp.js OSSys's, failing at once (no native addon can be built or loaded here); lib/commands/help.js, whose
pages are shown by bin/ossys-man.cjs, OSSys's, and lib/commands/help-search.js, which searches those pages as plain
text in place of docs/'s Markdown (npm-help.patch); the install scripts of packages, which run only once the user has
approved them (node_modules/ossys-scripts added; its use in node_modules/@npmcli/arborist, node_modules/pacote and
lib/commands/rebuild.js: install-scripts.patch). Staged by OSSys's
toolchains/ports/npm/build.sh.
npm's licence is LICENSE here (Artistic-2.0); THIRD-PARTY holds the licences of the packages it bundles.
EOT
mark_built npm
echo "port: npm $version -> $(find "$pkg" -type f | wc -l) files, $(du -sk "$pkg" | cut -f1) KiB"
