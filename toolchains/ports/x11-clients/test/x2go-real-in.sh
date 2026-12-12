# x2go against a real X2Go server: the part that runs inside OSSys (bash), driven by x2go-real.ts, which plays the
# page and the user. It follows a plan (PLAN in /tmp/real.env, words run in order):
#   start [legacy]    a new session as the X2Go application starts one (x2go -w -F -N test -g WxH -k us -L adsl -i <key>
#                     -d <desktop>); with legacy, on an X server with no window manager, as OSSys before 1.2.7 showed
#                     every session (Xossys without -fill, and x2go leaving the agent's modes alone, X2GO_REPAIR=0), so
#                     that the agent takes its full-screen mode
#   resume [legacy|norepair]  the session (the one started here, else the first listed) resumed in a window, at GEOM2
#                     (norepair: x2go leaves the agent's modes alone)
#   measure <label>   the sizes below, and a picture of the window
#   resizes <tag>     the window made each of SIZES in turn, measured after each
#   keys <combo>      a keystroke typed into the window, as ctrl+alt+f (the agent's switch_all_screens), ctrl+shift+alt+f
#                     (fullscreen) or ctrl+alt+r (resize)
#   log <label>       the agent's options and what its log says of sizes and full-screen mode
#   close             the window closed: x2go suspends the session
#   end               the session terminated
# Each measurement is a line "M <label> <what> <value>":
#   window  the session window's canvas (X's pixels), as the page last made it (printed by x2go-real.ts)
#   outer   Xossys's screen (xdpyinfo on the session's own X server)
#   agent   the agent's window on it (xwininfo: the root's mapped children)
#   session the session's screen on the server (xdpyinfo there, over ssh)
#   mode    the agent's full-screen flag, from the last size its log gives (none before it gives one)
# Steps for x2go-real.ts are lines "@@ <name> <words>"; it answers by making /tmp/go.<name>.
# Settings come in /tmp/real.env: HOST, USER_AT (user@host), KEY, GEOM (the -g size), GEOM2 (the resume's), DENSITY,
# SIZES (the window sizes to resize to, X's pixels, "WxH WxH ..."), DESKTOP (XFCE or LXDE), PLAN.
. /tmp/real.env
n=0
step() { n=$((n + 1)); echo "@@ s$n $*"; while [ ! -e /tmp/go.s$n ]; do sleep 0.2; done; }
SSH="ssh -i $KEY -o BatchMode=yes"
dense=(); [ "$DENSITY" -gt 1 ] && dense=(-D "$DENSITY")
SID=${SID:-}
# (OSSys's X server as it was before 1.2.7, for legacy: Xossys without -fill, so no window manager for the agent to find.)
printf '%s\n' '#!/bin/bash' 'a=(); for x in "$@"; do [ "$x" = -fill ] || a+=("$x"); done' 'exec /usr/bin/Xossys "${a[@]}"' > /tmp/Xlegacy
chmod 755 /tmp/Xlegacy

# The agent's full-screen flag, as its log last gave it with the session's size.
mode() {
  local m
  m=$($SSH "$USER_AT" "grep -h 'resized to geometry' ~/.x2go/C-$SID/session.log /tmp/.x2go-\$(id -un)/C-$SID/session.log 2>/dev/null | tail -n 1" | sed 's/.*fullscreen \[\([01]\)\].*/\1/')
  echo "${m:-none}"
}

# What the session shows, measured: Xossys's screen, the agent's window on it, the session's screen on the server.
measure() {
  local label=$1
  step shot "$label"
  echo "M $label outer $(xdpyinfo -display "$XD" 2>&1 | grep dimensions | tr -s ' ' | cut -d' ' -f3)"
  xwininfo -root -children -display "$XD" 2>&1 | grep -E '^ +0x' | grep -v ' 1x1+' | sed "s/^ */M $label agent /"
  echo "M $label session $($SSH "$USER_AT" "DISPLAY=:$SD xdpyinfo 2>&1 | grep dimensions" | tr -s ' ' | cut -d' ' -f3)"
  echo "M $label mode $(mode)"
}

# Waits for x2go to say it is connected (or to end); sets SID, SD (the session's display), XD (Xossys's).
connected() {
  for i in $(seq 1 600); do
    grep -q '^connected ' /tmp/x2go.out 2>/dev/null && break
    kill -0 "$X2GO" 2>/dev/null || { echo "FAIL x2go ended before connecting:"; cat /tmp/x2go.out /tmp/x2go.err; exit 1; }
    sleep 0.2
  done
  SID=$(grep '^session ' /tmp/x2go.out | head -1 | cut -d' ' -f2)
  SD=$(grep '^session ' /tmp/x2go.out | head -1 | sed 's/.* on display //')
  XD=$(grep "the session's window is X display" /tmp/x2go.err | head -1 | sed 's/.*X display //')
  echo "connected: session $SID on the server's :$SD, the window is $XD"
}

resizes() {
  local tag=$1
  for size in $SIZES; do
    step resize "${size%x*}" "${size#*x}"
    sleep "${SETTLE:-6}"
    measure "$tag-$size"
  done
}

# The server's own account of the session: its options and what its agent said of sizes and window managers.
agent_log() {
  echo "--- the agent's options and log ($1)"
  $SSH "$USER_AT" "d=/tmp/.x2go-\$(id -un)/C-$SID; cat \$d/options; echo; grep -aiE 'geometry|fullscreen|window manager|window mode|resize mode|Session:' \$d/session.log | tail -30"
}

set -- $PLAN
while [ $# -gt 0 ]; do
  op=$1; shift
  arg=
  case $op in
    measure|resizes|log) arg=$1; shift ;;
    start|resume) case "${1:-}" in legacy|norepair) arg=$1; shift ;; esac ;;
    keys) arg=$1; shift ;;
  esac
  case $op in
    start)
      $SSH "$USER_AT" 'for s in $(x2golistsessions | cut -d"|" -f2); do x2goterminate-session $s >/dev/null; done'
      xs=/usr/bin/Xossys repair=1; [ "$arg" = legacy ] && xs=/tmp/Xlegacy; [ "$arg" = legacy ] || [ "$arg" = norepair ] && repair=0
      rm -f /tmp/x2go.out /tmp/x2go.err
      X2GO_XSERVER=$xs X2GO_REPAIR=$repair x2go -w -F "${dense[@]}" -N test -g "$GEOM" -k us -L adsl -i "$KEY" -d "${DESKTOP:-XFCE}" "$USER_AT" >/tmp/x2go.out 2>/tmp/x2go.err &
      X2GO=$!
      connected
      step window
      sleep "${START_SETTLE:-20}" ;;
    resume)
      [ -n "$SID" ] || SID=$($SSH "$USER_AT" x2golistsessions | head -1 | cut -d'|' -f2)
      echo "listed: $($SSH "$USER_AT" x2golistsessions | cut -d'|' -f2,3,5)"
      xs=/usr/bin/Xossys repair=1; [ "$arg" = legacy ] && xs=/tmp/Xlegacy; [ "$arg" = legacy ] || [ "$arg" = norepair ] && repair=0
      rm -f /tmp/x2go.out /tmp/x2go.err
      X2GO_XSERVER=$xs X2GO_REPAIR=$repair x2go -w -F "${dense[@]}" -N test -g "$GEOM2" -k us -L adsl -i "$KEY" -r "$SID" "$USER_AT" >/tmp/x2go.out 2>/tmp/x2go.err &
      X2GO=$!
      connected
      step window
      sleep "${RESUME_SETTLE:-10}"
      # (x2go bringing the agent back to its window mode, and resuming it again after its resize keystroke: waited for,
      # until it says the session follows its window, or that it does not.)
      for i in $(seq 1 120); do
        grep -qE 'switching its resizing|leaving it, as' /tmp/x2go.err || break
        grep -qE 'and follows it|does not fill its window' /tmp/x2go.err && { sleep 3; break; }
        sleep 0.5
      done ;;
    measure) measure "$arg" ;;
    resizes) resizes "$arg" ;;
    log) agent_log "$arg" ;;
    keys) step keys "$arg"; sleep 8 ;;
    close)
      step close
      for i in $(seq 1 300); do kill -0 "$X2GO" 2>/dev/null || break; sleep 0.2; done
      kill -0 "$X2GO" 2>/dev/null && echo "FAIL x2go did not end when its window was closed"
      echo "x2go ended: $(tr '\n' ' ' < /tmp/x2go.out)"
      sed 's/^/x2go said: /' /tmp/x2go.err ;;
    end) $SSH "$USER_AT" "x2goterminate-session $SID" >/dev/null ;;
    *) echo "FAIL no such step in the plan: $op"; exit 1 ;;
  esac
done
echo "x2go-real-in.sh: finished"
