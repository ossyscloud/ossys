#!/usr/bin/env bash
# The tz database (IANA's tzdata, public domain), compiled into /usr/share/zoneinfo: one file a zone, read by the
# C library when TZ names a zone (TZ=Europe/London, or :Europe/London) or is not set (/etc/localtime, which FileSwitch
# makes a link to the zone the desktop is in: docs/ref/filesystems.md). Data only; nothing is compiled for OSSys.
#
#   <Area>/<Location>     each zone and each of its other names (`backward`'s links, as files of their own with the same
#                         contents, which the image stores once), compiled by zic -b slim: the transitions up to the
#                         last one the rules make, then the zone's POSIX rule (the file's footer), which musl applies
#                         past that. About 1 to 3 KB a zone.
#   zone.tab, zone1970.tab, iso3166.tab    the tables of zones by country, as the release has them (what tzselect and
#                         Python's zoneinfo listings read).
#   /usr/share/doc/tzdata/  the release's LICENSE and version.
#
# zic is built here from tzcode of the same release (public domain too), with the build machine's cc; it never goes into
# the image. Nothing else is fetched. The image keeps each zone a file of its own, fetched the first time a program
# reads it: a program that never reads one fetches nothing, and the usual reader (one zone, the local one) fetches a
# few KB (packages/image/src/cli.ts: not a bundle).
# To run it alone: toolchains/ports/tzdata/build.sh (or `pnpm ports tzdata`).
source "$(dirname "$0")/../lib.sh"
up_to_date tzdata && [ -f "$out/usr/share/zoneinfo/Europe/London" ] && exit 0

version=2026f
data_url=https://data.iana.org/time-zones/releases/tzdata$version.tar.gz
data_sha=01b4a91cec5167ed48c11e8ab78f2048cead78ce94b0cafcad0ae8c5a3044d3d
code_url=https://data.iana.org/time-zones/releases/tzcode$version.tar.gz
code_sha=5a18da01393679ef2559214dc687563f7f3d05691f6f58b7fbc0166f3e796cd6

# get <url> <sha256>: the tarball in the cache, downloaded once and checked each time. (The release's tarballs have
# no directory of their own, so lib.sh's fetch, which strips one, is not used.)
get() {
  local file="$ports/$(basename "$1")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$1"
  echo "$2  $file" | sha256sum -c - >/dev/null || { echo "port: tzdata: $1 is not the file pinned" >&2; exit 1; }
  echo "$file"
}
data="$(get $data_url $data_sha)"
code="$(get $code_url $code_sha)"

work="$ports/tzdata-$version"
rm -rf "$work" && mkdir -p "$work"
tar -xzf "$data" -C "$work"
tar -xzf "$code" -C "$work"
quietly "$work/zic.log" make -C "$work" CC=gcc zic

dest="$out/usr/share/zoneinfo"
rm -rf "$dest" && mkdir -p "$dest"
(cd "$work" && ./zic -b slim -d "$dest" africa antarctica asia australasia europe northamerica southamerica etcetera factory backward)
cp "$work/zone.tab" "$work/zone1970.tab" "$work/iso3166.tab" "$dest/"
doc="$out/usr/share/doc/tzdata"
rm -rf "$doc" && mkdir -p "$doc"
cp "$work/LICENSE" "$doc/LICENSE"
printf 'tzdata %s (IANA time zone database), from %s\n' "$version" "$data_url" > "$doc/SOURCE"
rm -rf "$work"
mark_built tzdata
