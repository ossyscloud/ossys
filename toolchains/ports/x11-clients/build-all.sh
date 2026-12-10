#!/usr/bin/env bash
# Builds the X client libraries and programs in dependency order (each recipe does nothing when it is
# up to date). The server's libraries and Xvfb (xorgproto ... xorg-server) are built by their own
# recipes first. To run it alone: toolchains/ports/x11-clients/build-all.sh
source "$(dirname "$0")/../lib.sh"
for r in xcb-proto libxcb libx11 libxext libxrender libxfixes libxi libxtst libxrandr libxcursor libice libsm \
  libxpm libxt libxmu libxaw xbitmaps xkbcomp twm x11-clients xterm xfonts; do
  "$(port "$r")/build.sh"
done
