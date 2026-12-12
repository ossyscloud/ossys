# x2go against a real X2Go server: the part that runs inside OSSys (bash), driven by x2go-real.ts, which plays the
# page and the user. It starts a session as the X2Go application does (x2go -w -F -N <name> -g WxH -k us -L adsl
# -i <key> -d XFCE), measures, has the window resized, suspends it by closing the window, resumes it at another
# size, and measures again. Each measurement is a line "M <label> <what> <value>":
#   window  the session window's canvas (X's pixels), as the page last made it (printed by x2go-real.ts)
#   outer   Xossys's screen (xdpyinfo on the session's own X server)
#   agent   the agent's window on it (xwininfo: the root's mapped children)
#   session the session's screen on the server (xdpyinfo there, over ssh)
# Steps for x2go-real.ts are lines "@@ <name> <words>"; it answers by making /tmp/go.<name>.
# Settings come in /tmp/real.env: HOST, USER_AT (user@host), KEY, GEOM (the -g size), GEOM2 (the resume's), DENSITY,
# SIZES (the window sizes to resize to, X's pixels, "WxH WxH ...").
. /tmp/real.env
n=0
step() { n=$((n + 1)); echo "@@ s$n $*"; while [ ! -e /tmp/go.s$n ]; do sleep 0.2; done; }
SSH="ssh -i $KEY -o BatchMode=yes"
dense=(); [ "$DENSITY" -gt 1 ] && dense=(-D "$DENSITY")

# What the session shows, measured: Xossys's screen, the agent's window on it, the session's screen on the server.
measure() {
  local label=$1
  step shot "$label"
  echo "M $label outer $(xdpyinfo -display "$XD" 2>&1 | grep dimensions | tr -s ' ' | cut -d' ' -f3)"
  xwininfo -root -children -display "$XD" 2>&1 | grep -E '^ +0x' | grep -v ' 1x1+' | sed "s/^ */M $label agent /"
  echo "M $label session $($SSH "$USER_AT" "DISPLAY=:$SD xdpyinfo 2>&1 | grep dimensions" | tr -s ' ' | cut -d' ' -f3)"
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
  $SSH "$USER_AT" "cat ~/.x2go/C-$SID/options; echo; grep -iE 'geometry|fullscreen|window manager|resiz|screen|randr|desktop' ~/.x2go/C-$SID/session.log | tail -40"
}

# ---- Start.
$SSH "$USER_AT" 'for s in $(x2golistsessions | cut -d"|" -f2); do x2goterminate-session $s >/dev/null; done'
# (LEGACY=1: the session is started without -F, as before 12 Dec 2026, when its agent found no window manager.)
start_fill=(-F); [ "${LEGACY:-0}" = 1 ] && start_fill=()
x2go -w "${start_fill[@]}" "${dense[@]}" -N test -g "$GEOM" -k us -L adsl -i "$KEY" -d XFCE "$USER_AT" >/tmp/x2go.out 2>/tmp/x2go.err &
X2GO=$!
connected
step window
sleep "${START_SETTLE:-20}"
measure start
agent_log start
resizes started

# ---- Suspend (the window closed) and resume at another size.
step close
for i in $(seq 1 300); do kill -0 "$X2GO" 2>/dev/null || break; sleep 0.2; done
kill -0 "$X2GO" 2>/dev/null && echo "FAIL x2go did not end when its window was closed"
echo "x2go ended: $(cat /tmp/x2go.out | tr '\n' ' ')"
echo "listed: $($SSH "$USER_AT" x2golistsessions | cut -d'|' -f2,3,5)"
rm -f /tmp/x2go.out /tmp/x2go.err
x2go -w -F "${dense[@]}" -N test -g "$GEOM2" -k us -L adsl -i "$KEY" -r "$SID" "$USER_AT" >/tmp/x2go.out 2>/tmp/x2go.err &
X2GO=$!
connected
# (A session in the agent's full-screen mode: x2go says so, and shows it at its own size.)
grep '^fixed-size ' /tmp/x2go.out && grep 'full-screen mode' /tmp/x2go.err
step window
sleep "${RESUME_SETTLE:-10}"
measure resumed
agent_log resumed
if [ "${KEYS:-0}" = 1 ]; then
  step keys
  sleep 8
  measure keyed
  agent_log keyed
fi
resizes resumed

# ---- End: the session terminated.
step close
for i in $(seq 1 300); do kill -0 "$X2GO" 2>/dev/null || break; sleep 0.2; done
$SSH "$USER_AT" "x2goterminate-session $SID" >/dev/null
echo "x2go-real-in.sh: finished"
