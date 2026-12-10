#!/usr/bin/env bash
# npm, Node's package manager, for the Node personality: the release Node 24.11.1 ships (npm 11.6.2,
# Artistic-2.0; its bundled dependencies ISC, MIT, BSD-2/3-Clause, Apache-2.0, BlueOak-1.0.0, CC0-1.0 and CC-BY-3.0,
# nothing GPL). JavaScript only, nothing compiled: it is unpacked as published and staged in .cache/ports/npm/root as
# the image has it (packages/image/src/cli.ts takes it whole):
#   usr/lib/node_modules/npm   the package, less its docs/ and man/ (HTML and man pages: there is no man here)
#   usr/lib/node_modules/npm/npmrc   npm's "builtin" settings (OSSys's: below)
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
up_to_date npm && [ -f "$root/usr/lib/node_modules/npm/package.json" ] && exit 0

src="$(fetch "https://registry.npmjs.org/npm/-/npm-$version.tgz" "$sha")"
rm -rf "$root" && mkdir -p "$root/usr/lib/node_modules" "$root/usr/bin" "$root/usr/share/doc/npm"
pkg="$root/usr/lib/node_modules/npm"
cp -a "$src" "$pkg"
rm -rf "$pkg/docs" "$pkg/man" "$pkg"/bin/*.cmd "$pkg"/bin/*.ps1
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
npm $version, unchanged, as published on the npm registry:
  https://registry.npmjs.org/npm/-/npm-$version.tgz (SHA-256 $sha)
Its source is https://github.com/npm/cli (tag v$version). Left out of OSSys's image: docs/, man/ and bin/'s Windows
scripts. Added: npmrc (OSSys's builtin settings). Staged by OSSys's toolchains/ports/npm/build.sh.
npm's licence is LICENSE here (Artistic-2.0); THIRD-PARTY holds the licences of the packages it bundles.
EOT
mark_built npm
echo "port: npm $version -> $(find "$pkg" -type f | wc -l) files, $(du -sk "$pkg" | cut -f1) KiB"
