# Xossys's test script, run in bash inside OSSys by run.ts, which acts as the page and the user meanwhile.
# Lines "ok ..." and "FAIL ..." are checks; "@@ ..." lines tell run.ts where things are, and it answers by
# making /tmp/go.<step>. The last line is "test.sh: finished".
export PATH=/bin:/usr/bin
ok() { echo "ok $*"; }
fail() { echo "FAIL $*"; }
expect() { local what="$1"; shift; if "$@"; then ok "$what"; else fail "$what"; fi; }
retry() { # retry N command...: up to N times, a quarter of a second apart
  local n="$1" i; shift
  for i in $(seq "$n"); do "$@" > /tmp/retry.out 2>&1 && { cat /tmp/retry.out; return 0; }; sleep 0.25; done
  cat /tmp/retry.out; return 1
}
step() { echo "@@ $*"; local i; for i in $(seq 400); do [ -e "/tmp/go.$1" ] && return 0; sleep 0.1; done; fail "run.ts did not answer step $1"; }
# The client window's place on the screen, as "x y".
place() { xwininfo -name "$1" 2>/dev/null | sed -n 's/.*Absolute upper-left \([XY]\): *\(-\{0,1\}[0-9]*\).*/\2/p' | tr '\n' ' '; }

# The server rooted, twm and an xterm, as a user would start them (rootless.sh tries the other way).
XSTART_SERVER_ARGS="-screen 640x480" xstart -rooted xterm -geometry 50x8+10+300 -title term -e /bin/bash --norc > /tmp/xstart.out 2>&1 &
retry 120 xdpyinfo -display :0 > /tmp/dpyinfo.txt && ok "xstart started the server, and xdpyinfo reached it" || { fail "the server did not start"; cat /tmp/xstart.out /tmp/Xossys.0.log; echo "test.sh: finished"; exit 1; }
retry 20 test -s /tmp/.X0-lock > /dev/null
server=$(tr -d ' ' < /tmp/.X0-lock)
grep -E 'dimensions|depth of root' /tmp/dpyinfo.txt
expect "the screen is 640x480" grep -q 'dimensions: *640x480 pixels' /tmp/dpyinfo.txt
# (MIT-SHM is listed for Linux programs alone, ADR 0137: OSSys's own cannot make a segment.)
expect "MIT-SHM is not listed for OSSys's own programs" sh -c "grep -q XTEST /tmp/dpyinfo.txt && ! grep -q MIT-SHM /tmp/dpyinfo.txt"

xsetroot -solid '#336699'
xclock -geometry 120x120+480+40 -update 1 > /tmp/xclock.log 2>&1 &
xev -geometry 200x150+400+300 > /tmp/xev.out 2>&1 &
for w in term xclock "Event Tester"; do retry 120 sh -c "xwininfo -name '$w' | grep -q IsViewable" > /dev/null && ok "$w is mapped" || fail "$w is not mapped"; done
sleep 1
step 1 "drawn"

# Typing into xterm (focus follows the pointer under twm): run.ts types "echo A$DISPLAY >/tmp/typed" and Return.
set -- $(place term)
step 2 "term $1 $2"
retry 40 test -s /tmp/typed && ok "the shell in xterm ran what was typed" || fail "the shell in xterm ran nothing"
expect "with Shift's capitals and signs, and DISPLAY set by xstart" grep -qx 'A:0' /tmp/typed

# Buttons and the wheel, in xev.
set -- $(place "Event Tester")
step 3 "xev $1 $2"
sleep 1
for b in 1 2 3 4 5 6 7 8 9; do
  grep -q "ButtonPress event.*" /tmp/xev.out && grep -A3 'ButtonPress event' /tmp/xev.out | grep -q "button $b," && ok "xev heard button $b" || fail "xev did not hear button $b"
done
expect "xev heard the key a" grep -q 'keysym 0x61, a)' /tmp/xev.out

# Dragging xclock's title bar with twm.
before=$(place xclock)
set -- $before
step 4 "xclock $1 $2"
retry 40 sh -c "[ \"\$(xwininfo -name xclock | sed -n 's/.*Absolute upper-left X: *//p')\" -ne $1 ]" > /dev/null  # (run.ts drags it 60 left and 40 down)
after=$(place xclock)
echo "xclock was at $before, now at $after"
set -- $before $after
[ $(($1 - $3)) -ge 40 ] && [ $(($4 - $2)) -ge 25 ] && ok "twm moved xclock by its title bar" || fail "xclock did not move with its title bar"

# The user resizes the window: the screen follows (RandR).
step 5 "resize"
retry 40 sh -c "xdpyinfo | grep -q 'dimensions: *700x520 pixels'" > /dev/null && ok "the screen is 700x520 after the window was" || fail "the screen did not follow the window: $(xdpyinfo | grep dimensions)"

# Two figures.
xperf 1 > /tmp/xperf.out 2>&1; grep xperf /tmp/xperf.out

# -fill: a top-level window is kept the window's size at the screen's top left (X2Go's agent in its one window).
Xossys :3 -screen 400x300 -fill > /tmp/fill.log 2>&1 &
fill=$!
retry 120 xdpyinfo -display :3 > /dev/null
xev -display :3 -geometry 100x80+20+30 > /dev/null 2>&1 &
retry 40 sh -c "xwininfo -display :3 -name 'Event Tester' | grep -q -- '-geometry 400x300+0+0'" > /dev/null && ok "-fill: a window asked for at 100x80+20+30 fills the screen" || fail "-fill: $(xwininfo -display :3 -name 'Event Tester' | grep geometry; tail -3 /tmp/fill.log)"
# (And what X2Go's agent needs before it will follow its window: a screen larger than the window, and a window manager found.)
twm -display :3 > /tmp/fill-twm.out 2>&1 &
fillwm=$!
xdpyinfo -display :3 | grep dimensions | grep -qv ' 400x300 ' && retry 40 grep -qi 'another window manager' /tmp/fill-twm.out > /dev/null && ok "-fill: the screen is larger than the window, and a window manager is refused" || fail "-fill: $(xdpyinfo -display :3 | grep dimensions; head -2 /tmp/fill-twm.out)"
kill $fillwm 2>/dev/null
kill $fill

# Closing the window ends the server, and its clients with it.
step 6 "close"
for i in $(seq 100); do [ -e /proc/$server/status ] || break; sleep 0.1; done
[ -e /proc/$server/status ] && fail "the server did not end" || ok "closing the window ended the server"
wait
echo "--- the server's log"; head -20 /tmp/Xossys.0.log
echo "test.sh: finished"
