#!/usr/bin/env bash
# A small Xcursor theme, "default", staged in .cache/ports/x11/root/usr/share/icons/default (where libXcursor
# looks: libxcursor's --with-icondir). One tiny file for each name Xossys maps to a desktop pointer; libXcursor
# gives every cursor it loads its name (XFixesSetCursorName), so the server shows the desktop's own pointer
# (GTK asks for "pointer" over a link, "text", "col-resize" ...; without a theme it settles for the arrow
# before the server hears). Made on the build machine by mkcursors.py; nothing is copied from another theme.
source "$(dirname "$0")/../lib.sh"
dest="$ports/x11/root/usr/share/icons/default"
rm -rf "$dest"
python3 "$(dirname "$0")/mkcursors.py" "$dest/cursors"
printf '[Icon Theme]\nName=OSSys\n' > "$dest/index.theme"
echo "port: xcursor-theme ($(du -sk "$dest" | cut -f1) KiB on disc)"
