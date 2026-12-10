#!/usr/bin/env bash
# PhysicsFS 3.2.0, a virtual file system of directories and archives (zip, 7z, grp, wad, iso9660,
# ...) for games, as a static library. Unpatched. Licence: zlib (LICENSE.txt).
#
# Threads only, as SDL is: built with ossys-cc -pthread into .cache/ports/dev-threads. Nothing of
# it goes in the image.
#
# Not built by CMake: the library is its sources compiled one by one, the list
# being the release's own (CMakeLists.txt's PHYSFS_SRCS, less the files for other systems). The
# CD-ROM detection (getmntent over /etc/mtab) is left out: there are no discs to find.
# The release is GitHub's archive of the tag, so it is fetched under a name of its own.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=3.2.0
up_to_date physfs "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libphysfs.a" ] && exit 0

url="https://github.com/icculus/physfs/archive/refs/tags/release-$version.tar.gz"
file="$ports/physfs-$version.tar.gz" src="$ports/physfs-$version"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "1991500eaeb8d5325e3a8361847ff3bf8e03ec89252b7915e1f25b3f8ab5d560  $file" | sha256sum -c - >/dev/null
rm -rf "$src" && mkdir -p "$src" && tar -xzf "$file" -C "$src" --strip-components=1
cd "$src/src"

files=(physfs.c physfs_byteorder.c physfs_unicode.c physfs_platform_posix.c physfs_platform_unix.c
  physfs_archiver_dir.c physfs_archiver_unpacked.c physfs_archiver_grp.c physfs_archiver_hog.c physfs_archiver_7z.c
  physfs_archiver_mvl.c physfs_archiver_qpak.c physfs_archiver_wad.c physfs_archiver_zip.c physfs_archiver_slb.c
  physfs_archiver_iso9660.c physfs_archiver_vdf.c)
objects=()
for f in "${files[@]}"; do
  quietly "${f%.c}.log" nice "$CC" -O2 -pthread -DPHYSFS_NO_CDROM_SUPPORT=1 -c "$f" -o "${f%.c}.o"
  objects+=("${f%.c}.o")
done
rm -f "$dev/lib/libphysfs.a"
"$AR" rcs "$dev/lib/libphysfs.a" "${objects[@]}"
install -D -m 644 physfs.h "$dev/include/physfs.h"
mark_built physfs
echo "port: physfs $version (threads) -> $(( $(stat -c %s "$dev/lib/libphysfs.a") / 1024 )) KiB"
