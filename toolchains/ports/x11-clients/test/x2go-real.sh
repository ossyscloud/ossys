#!/bin/bash
# x2go against a real X2Go server: run from the host (not in the dev container), with Docker and the internet. Not
# part of `pnpm check`. It builds a throwaway Debian container with x2goserver, XFCE and sshd (the image
# ossys-x2go-rig, the container x2gorig, on the dev container's network ossys_default), gives it a key made for the
# run, then runs x2go-real.ts in the dev container once for each density asked for: a session started as the X2Go
# application starts one (x2go -w -F ... -d XFCE), its window resized, suspended by closing it, resumed at another
# size, resized again; each step's sizes (the window, Xossys's screen, the agent's window, the session's screen on
# the server) in a table, PASS when every window and session agree. The pictures of the window go to
# $X2GO_REAL_OUT (default .x2go-real in the current directory). The container and its image are removed at the end
# (X2GO_REAL_KEEP=1 keeps them). Needs the image built first (pnpm image: /bin/x2go, the X tree, nxproxy, ssh).
#
#   toolchains/ports/x11-clients/test/x2go-real.sh [density ...]     (densities 1 and 2 if none given)
#
# X2GO_REAL_LEGACY=1 starts the session without -F, as OSSys before 1.2.7 did (its agent then keeps full-screen
# mode, and a resume must say so and show it at its own size); the other X2GO_REAL_* settings are x2go-real.ts's.
# Docker is run as `sg docker -c` when the user is not in the docker group already.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
out=${X2GO_REAL_OUT:-$PWD/.x2go-real}
densities=("$@"); [ ${#densities[@]} -gt 0 ] || densities=(1 2)
work=$(mktemp -d)
d() { if id -nG | grep -qw docker; then docker "$@"; else sg docker -c "$(printf '%q ' docker "$@")"; fi; }
cleanup() {
  rm -rf "$work"
  [ "${X2GO_REAL_KEEP:-0}" = 1 ] && return
  d rm -f x2gorig > /dev/null 2>&1 || true
  d image rm ossys-x2go-rig > /dev/null 2>&1 || true
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N '' -f "$work/id"
cat > "$work/Dockerfile" <<'EOF'
FROM debian:stable
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends x2goserver x2goserver-xsession openssh-server xterm \
    xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfconf thunar dbus-x11 x11-utils x11-xserver-utils procps \
    libencode-locale-perl && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash tester && mkdir -p /run/sshd /home/tester/.ssh && chmod 700 /home/tester/.ssh
COPY id.pub /home/tester/.ssh/authorized_keys
RUN chown -R tester:tester /home/tester/.ssh && chmod 600 /home/tester/.ssh/authorized_keys
CMD ["/usr/sbin/sshd", "-D", "-e"]
EOF
d build -q -t ossys-x2go-rig "$work" > /dev/null
d rm -f x2gorig > /dev/null 2>&1 || true
d run -d --name x2gorig --hostname x2gorig --network ossys_default ossys-x2go-rig > /dev/null
cd "$repo"
d compose exec -T dev mkdir -p /tmp/x2go-real
d compose cp "$work/id" dev:/tmp/x2go-real/key
mkdir -p "$out"
status=0
for n in "${densities[@]}"; do
  echo "--- density $n"
  d compose exec -T -e X2GO_REAL_DENSITY="$n" -e X2GO_REAL_LEGACY="${X2GO_REAL_LEGACY:-0}" dev bash -c \
    'cd /workspace && rm -rf /tmp/x2go-real/shots && X2GO_REAL_KEY=/tmp/x2go-real/key X2GO_REAL_SHOTS=/tmp/x2go-real/shots node toolchains/ports/x11-clients/test/x2go-real.ts' \
    | tee "$out/density-$n.log" | grep -E '^(density|step|start|started|resumed|keyed|PASS|FAIL)' || true
  grep -qx PASS "$out/density-$n.log" || status=1
  d compose cp dev:/tmp/x2go-real/shots/. "$out/" > /dev/null 2>&1 || true
done
exit $status
