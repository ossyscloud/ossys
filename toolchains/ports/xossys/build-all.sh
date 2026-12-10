#!/usr/bin/env bash
# Builds X for the image in dependency order (each recipe does nothing when it is up to date): the server's
# libraries, the xorg-server recipe (Xvfb, for the tests, and the keymap), the client libraries and
# programs (x11-clients/build-all.sh, fonts included), then Xossys. `pnpm ports` runs it after zlib and
# openssl, which the server needs. To run it alone: toolchains/ports/xossys/build-all.sh
source "$(dirname "$0")/../lib.sh"
for r in xorgproto xtrans libxau libxkbfile libfontenc libxfont2 pixman xorg-server; do
  "$(port "$r")/build.sh"
done
"$(port x11-clients)/build-all.sh"
"$(port xossys)/build.sh"
