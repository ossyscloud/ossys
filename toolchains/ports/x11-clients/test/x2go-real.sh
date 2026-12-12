#!/bin/bash
# x2go against a real X2Go server: run from the host (not in the dev container), with Docker and the internet. Not
# part of `pnpm check`. It builds a throwaway Debian container with x2goserver, XFCE, LXDE and sshd (the image
# ossys-x2go-rig, the container x2gorig, on the dev container's network ossys_default), gives it a key made for the
# run, then runs x2go-real.ts in the dev container once for each density asked for: a session started as the X2Go
# application starts one (x2go -w -F ... -d XFCE), its window resized, suspended by closing it, resumed at another
# size, resized again; each step's sizes (the window, Xossys's screen, the agent's window, the session's screen on
# the server) and the agent's full-screen flag in a table, PASS when every window and session agree and the agent is
# in its window mode. The pictures of the window go to $X2GO_REAL_OUT (default .x2go-real in the current directory).
# The containers and their images are removed at the end (X2GO_REAL_KEEP=1 keeps them). Needs the image built first
# (pnpm image: /bin/x2go, the X tree, nxproxy, ssh).
#
#   toolchains/ports/x11-clients/test/x2go-real.sh [density ...]     (densities 1 and 2 if none given)
#
# X2GO_REAL_SESSION=LXDE uses LXDE in place of XFCE. X2GO_REAL_LEGACY=1 starts the session on an X server with no
# window manager, as OSSys before 1.2.7 showed every session, so that its agent takes its full-screen mode, which the
# resume must bring it out of. X2GO_REAL_LINUX=1 is the round trip with X2Go's own client, x2goclient, run in a second
# container (x2gorig-client: Xvfb with Xorg's depths, openbox, xdotool): it starts a session in a 1000 by 700 window
# (and with X2GO_REAL_LINUX_FULL=1 types Ctrl+Alt+F into it, putting it in full-screen mode); the session is
# suspended, resumed in OSSys at each density and resized there, suspended again, and resumed by x2goclient once more,
# which must show it in its window mode, the session the window's size, and follow its window (lines
# "L <step> window <size> session <size> full-screen <flag>", and the pictures linux-<step>.png).
# The other X2GO_REAL_* settings are x2go-real.ts's. Docker is run as `sg docker -c` when the user is not in the
# docker group already.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
out=${X2GO_REAL_OUT:-$PWD/.x2go-real}
densities=("$@"); [ ${#densities[@]} -gt 0 ] || densities=(1 2)
desk=${X2GO_REAL_SESSION:-XFCE}
work=$(mktemp -d)
d() { if id -nG | grep -qw docker; then docker "$@"; else sg docker -c "$(printf '%q ' docker "$@")"; fi; }
cleanup() {
  rm -rf "$work"
  [ "${X2GO_REAL_KEEP:-0}" = 1 ] && return
  d rm -f x2gorig x2gorig-client > /dev/null 2>&1 || true
  d image rm ossys-x2go-rig ossys-x2go-rig-client > /dev/null 2>&1 || true
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N '' -f "$work/id"
cat > "$work/Dockerfile" <<'EOF'
FROM debian:stable
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends x2goserver x2goserver-xsession openssh-server xterm \
    xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfconf thunar dbus-x11 x11-utils x11-xserver-utils procps \
    lxde-core lxsession lxpanel openbox pcmanfm libencode-locale-perl && rm -rf /var/lib/apt/lists/*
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

# ---- X2Go's own client (X2GO_REAL_LINUX=1).
linux() { d exec -u client -e DISPLAY=:1 -e HOME=/home/client x2gorig-client bash -c "$1"; }
server() { d exec x2gorig su tester -c "$1"; }
agent_window() { linux 'for w in $(xdotool search --class X2GoAgent 2>/dev/null); do xwininfo -id $w | grep -q IsViewable && echo $w; done | head -1'; }
# Starts x2goclient on the connection "rig": it starts a session, or resumes the one suspended.
linux_connect() {
  linux 'pkill -x x2goclient; setsid x2goclient --session-conf=/home/client/sessions --session=rig --no-menu --add-to-known-hosts --close-disconnect > /tmp/xc.log 2>&1 < /dev/null &'
  local w=
  for i in $(seq 1 60); do w=$(agent_window); [ -n "$w" ] && break; sleep 1; done
  [ -n "$w" ] || { echo "FAIL x2goclient showed no session"; status=1; return 1; }
  sleep 12
}
# The session as x2goclient shows it: its window, the session's screen, the agent's full-screen flag; a picture.
linux_measure() {
  local label=$1 w sid sd aw ss mode
  w=$(agent_window); sid=$(server x2golistsessions | head -1 | cut -d'|' -f2); sd=$(server x2golistsessions | head -1 | cut -d'|' -f3)
  aw=$(linux "xwininfo -id $w | grep -E '^ +(Width|Height)' | tr -s ' ' | cut -d' ' -f3 | paste -sd x")
  ss=$(server "DISPLAY=:$sd xdpyinfo | grep dimensions" | tr -s ' ' | cut -d' ' -f3)
  mode=$(server "grep -h 'resized to geometry' ~/.x2go/C-$sid/session.log | tail -n 1" | sed 's/.*fullscreen \[\([01]\)\].*/\1/')
  echo "L $label window $aw session $ss full-screen $mode"
  linux "import -window root /tmp/shot.png" && d cp x2gorig-client:/tmp/shot.png "$out/linux-$label.png" > /dev/null
  if [ "$aw" != "$ss" ] || [ "$mode" != 0 ]; then echo "FAIL $label: x2goclient's window and the session differ, or the agent is full-screen"; status=1; fi
}
linux_suspend() {
  linux 'pkill -x x2goclient' || true
  sleep 1
  local sid; sid=$(server x2golistsessions | head -1 | cut -d'|' -f2)
  [ "$(server x2golistsessions | head -1 | cut -d'|' -f5)" = R ] && server "x2gosuspend-session $sid" > /dev/null
  sleep 3
}
if [ "${X2GO_REAL_LINUX:-0}" = 1 ]; then
  printf '%s\n' 'FROM debian:stable' 'ENV DEBIAN_FRONTEND=noninteractive' \
    'RUN apt-get update && apt-get install -y --no-install-recommends x2goclient xvfb openbox xdotool x11-utils imagemagick openssh-client procps && rm -rf /var/lib/apt/lists/*' \
    'RUN useradd -m -s /bin/bash client' 'CMD ["sleep", "infinity"]' > "$work/Dockerfile"
  d build -q -t ossys-x2go-rig-client "$work" > /dev/null
  d rm -f x2gorig-client > /dev/null 2>&1 || true
  d run -d --name x2gorig-client --network ossys_default ossys-x2go-rig-client > /dev/null
  d cp "$work/id" x2gorig-client:/home/client/id
  printf '%s\n' '[rig]' name=rig host=x2gorig user=tester sshport=22 key=/home/client/id autologin=true "command=$desk" \
    fullscreen=false width=1000 height=700 link=ADSL pack=16m-jpeg quality=9 sound=false print=false usekbd=true type=auto \
    layout=us clipboard=none xinerama=false rootless=false published=false speed=2 > "$work/sessions"
  d cp "$work/sessions" x2gorig-client:/home/client/sessions
  d exec x2gorig-client bash -c 'mkdir -p /home/client/.ssh && ssh-keyscan x2gorig > /home/client/.ssh/known_hosts 2>/dev/null; chown -R client /home/client'
  # (Xorg's seven depths: an agent will not resume on an X server whose depths differ from those it started on.)
  d exec -d -u client x2gorig-client Xvfb :1 -screen 0 1920x1080x24 -pixdepths 1 4 8 15 16 24 32 -nolisten tcp
  sleep 2
  d exec -d -u client -e DISPLAY=:1 x2gorig-client openbox
  sleep 2
  server 'for s in $(x2golistsessions | cut -d"|" -f2); do x2goterminate-session $s > /dev/null; done'
  linux_connect && linux_measure started
  if [ "${X2GO_REAL_LINUX_FULL:-0}" = 1 ]; then
    linux "xdotool key --window $(agent_window) ctrl+alt+f"
    sleep 6
    echo "L full-screen-by-key $(server "grep -h 'resized to geometry' ~/.x2go/C-*/session.log | tail -n 1")"
  fi
  linux_suspend
fi

for n in "${densities[@]}"; do
  echo "--- density $n"
  plan=()
  [ "${X2GO_REAL_LINUX:-0}" = 1 ] && plan=(-e "X2GO_REAL_PLAN=resume measure resumed log resumed resizes resumed close")
  d compose exec -T -e X2GO_REAL_DENSITY="$n" -e X2GO_REAL_LEGACY="${X2GO_REAL_LEGACY:-0}" -e X2GO_REAL_SESSION="$desk" "${plan[@]}" \
    -e X_TIMEOUT="${X_TIMEOUT:-2400}" dev bash -c \
    'cd /workspace && rm -rf /tmp/x2go-real/shots && X2GO_REAL_KEY=/tmp/x2go-real/key X2GO_REAL_SHOTS=/tmp/x2go-real/shots node toolchains/ports/x11-clients/test/x2go-real.ts' \
    | tee "$out/density-$n.log" | grep -E '^(density|step|start|started|resumed|keyed|spoilt|PASS|FAIL|x2go said: x2go: the session.s agent)' || true
  grep -qx PASS "$out/density-$n.log" || status=1
  d compose cp dev:/tmp/x2go-real/shots/. "$out/" > /dev/null 2>&1 || true
  if [ "${X2GO_REAL_LINUX:-0}" = 1 ]; then
    # (Left by OSSys: x2goclient must find the session in its window mode, and follow its window.)
    linux_connect && linux_measure "after-density-$n"
    linux "xdotool windowsize $(agent_window) 1300 820"
    sleep 6
    linux_measure "after-density-$n-1300x820"
    linux_suspend
  fi
done
exit $status
