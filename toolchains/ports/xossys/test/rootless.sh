# Xossys's rootless test script, run in bash inside OSSys by
# run.ts after test.sh, which plays the page and the user meanwhile. As test.sh: "ok ..." and "FAIL ..."
# lines are checks, "@@ <step> ..." lines tell run.ts where things are and it answers by making
# /tmp/go.r<step>; the last line is "rootless.sh: finished".
export PATH=/bin:/usr/bin DISPLAY=:0
ok() { echo "ok $*"; }
fail() { echo "FAIL $*"; }
retry() { # retry N command...: up to N times, a quarter of a second apart
  local n="$1" i; shift
  for i in $(seq "$n"); do "$@" > /tmp/retry.out 2>&1 && { cat /tmp/retry.out; return 0; }; sleep 0.25; done
  cat /tmp/retry.out; return 1
}
step() { echo "@@ r$*"; local i; for i in $(seq 400); do [ -e "/tmp/go.r$1" ] && return 0; sleep 0.1; done; fail "run.ts did not answer step r$1"; }
said() { retry 60 grep -q "$1" /tmp/wm.out > /dev/null; }

# The server rootless, as xstart starts it (no -screen: the root is the desktop's size, which run.ts made
# 1280x800), and the test client's two windows.
rm -f /run/X0.lock /tmp/.X0-lock /tmp/.X11-unix/X0
XSTART_SERVER_ARGS="-idle 2" xstart /bin/xwmtest > /tmp/wm.out 2> /tmp/xstart.out &
xs=$!
retry 120 xdpyinfo > /tmp/dpyinfo.txt && ok "xstart started the server rootless" || { fail "the server did not start"; cat /tmp/xstart.out /run/Xossys.0.log; echo "rootless.sh: finished"; exit 1; }
grep -q 'dimensions: *1280x800 pixels' /tmp/dpyinfo.txt && ok "the root is 1280x800" || fail "the root is $(grep dimensions /tmp/dpyinfo.txt)"
for w in alpha beta; do retry 120 sh -c "xwininfo -name $w | grep -q IsViewable" > /dev/null && ok "$w is mapped" || fail "$w is not mapped"; done
sleep 1
step 1 "mapped"

# The user moved alpha on the desktop: X has it there too.
step 2 "move"
retry 40 sh -c "xwininfo -name alpha | grep -q 'Absolute upper-left X: *300'" > /dev/null && ok "moving the desktop window moved the X window" || fail "alpha is at $(xwininfo -name alpha | grep Absolute | tr -s ' ' | tr '\n' ' ')"
said "configure alpha 300 260" && ok "alpha heard where it went" || fail "alpha did not hear it was moved: $(grep configure /tmp/wm.out | tail -n 2)"
step 3 "focus"
said "focus beta" && ok "the desktop window with the keyboard has X's focus" || fail "beta was not focused: $(cat /tmp/wm.out)"
said "key beta q" && ok "typing reached the focused window" || fail "beta did not hear the key: $(cat /tmp/wm.out)"
said "leave beta" && ok "the pointer leaving beta's desktop window left beta in X" || fail "beta did not hear the pointer leave: $(cat /tmp/wm.out)"
step 4 "menu"
said "popup " && ok "the menu button opened the popup" || fail "no popup: $(cat /tmp/wm.out)"
set -- $(sed -n 's/^popup \([0-9]*\) \([0-9]*\)$/\1 \2/p' /tmp/wm.out)
step 5 "popup $1 $2"
said "popup-key w" && ok "a key went to the popup holding the keyboard grab" || fail "the popup did not hear the key: $(cat /tmp/wm.out)"
said "popup-press" && ok "a press while the popup held the grab went to it" || fail "the popup did not hear the press: $(cat /tmp/wm.out)"
# The browser's window was resized: the root follows the desktop.
step 8 "resize"
said "root 1000 700" && ok "the root followed the desktop's size (ConfigureNotify on the root)" || fail "the root was not resized: $(grep root /tmp/wm.out)"
retry 20 sh -c "xdpyinfo | grep -q 'dimensions: *1000x700 pixels'" > /dev/null && ok "and new clients see it" || fail "xdpyinfo says $(xdpyinfo | grep dimensions)"
step 6 "close"
said "delete beta" && ok "the close tool asked beta to close (WM_DELETE_WINDOW)" || fail "beta was not asked: $(cat /tmp/wm.out)"
said "ask beta" && ok "beta asked first" || fail "beta did not ask: $(cat /tmp/wm.out)"
step 9 "asked"
said "delete ask" && ok "the close tool asked the dialogue to close, and beta with it" || fail "ask was not asked: $(cat /tmp/wm.out)"
step 7 "closed"
said "delete alpha" && ok "and alpha" || fail "alpha was not asked: $(cat /tmp/wm.out)"
# With no window and no client left, the server ends by itself (here after two seconds; ending can take a few more under load), and xstart with it.
for i in $(seq 600); do kill -0 $xs 2> /dev/null || break; sleep 0.1; done
kill -0 $xs 2> /dev/null && fail "the server did not end when idle" || ok "the server ended once idle"
wait
echo "--- the client"; cat /tmp/wm.out | head -30
echo "--- the server's log"; head -20 /run/Xossys.0.log
echo "rootless.sh: finished"
