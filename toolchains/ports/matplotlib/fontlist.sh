#!/usr/bin/env bash
# matplotlib's list of the image's fonts, staged as /usr/share/matplotlib/fontlist-v<N>.json with the names of the
# system's font files it was made from (fontlist-v<N>.files), so that the first figure in a new home neither fetches
# every font of the image nor waits for them to be read (fontlist-patch.py, which build.sh applies, says how it is
# used and when matplotlib's own scan still runs). Run near the end of `pnpm ports`, after every recipe and component
# that stages fonts in /usr/share/fonts; made again when those files, matplotlib or this recipe change.
source "$(dirname "$0")/../lib.sh"
here="$(port matplotlib)"
site="$out/usr/lib/python3.14/site-packages"
[ -f "$site/matplotlib/font_manager.py" ] || exit 0
grep -q _ossys_fontmanager "$site/matplotlib/font_manager.py" || { echo "port: matplotlib/fontlist: font_manager.py is not the recipe's" >&2; exit 1; }
kept="$ports/matplotlib-fontlist"
fonts="$out/usr/share/fonts"
want_from="$(cat "$here/fontlist.sh" "$here/fontlist.ts" "$ports/.matplotlib.built" <([ -d "$fonts" ] && cd "$fonts" && find . -type f | LC_ALL=C sort | xargs -r sha256sum) | sha256sum | cut -d' ' -f1)"
if [ "$(cat "$ports/.matplotlib-fontlist.built" 2>/dev/null)" != "$want_from" ] || [ -z "$(ls "$kept" 2>/dev/null)" ]; then
  rm -rf "$kept"
  node "$here/fontlist.ts" "$kept"
  echo "$want_from" > "$ports/.matplotlib-fontlist.built"
fi
rm -rf "$out/usr/share/matplotlib"
mkdir -p "$out/usr/share/matplotlib"
cp "$kept"/* "$out/usr/share/matplotlib/"
