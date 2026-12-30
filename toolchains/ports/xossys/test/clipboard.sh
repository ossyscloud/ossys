# Xossys's clipboard test script, run in bash
# inside OSSys by run.ts after rootless.sh, which plays the page meanwhile. As there: "ok ..." and "FAIL ..."
# lines are checks, "@@ c<step> ..." lines tell run.ts where things are and it answers by making
# /tmp/go.c<step>; the last line is "clipboard.sh: finished".
export PATH=/bin:/usr/bin DISPLAY=:0
ok() { echo "ok $*"; }
fail() { echo "FAIL $*"; }
retry() { # retry N command...: up to N times, a quarter of a second apart
  local n="$1" i; shift
  for i in $(seq "$n"); do "$@" > /tmp/retry.out 2>&1 && { cat /tmp/retry.out; return 0; }; sleep 0.25; done
  cat /tmp/retry.out; return 1
}
step() { echo "@@ c$*"; local i; for i in $(seq 400); do [ -e "/tmp/go.c$1" ] && return 0; sleep 0.1; done; fail "run.ts did not answer step c$1"; }
is() { [ "$(xcliptest get "$1" "$2")" = "$3" ]; }

rm -f /run/X0.lock /tmp/.X0-lock /tmp/.X11-unix/X0
# The server, with a client that takes CLIPBOARD as it starts.
XSTART_SERVER_ARGS="-screen 1024x768 -idle 2" xstart /bin/xcliptest own CLIPBOARD "from X: é" 60 > /tmp/own1.out 2> /tmp/xstart.out &
xs=$!
retry 120 grep -q owner /tmp/own1.out > /dev/null && ok "an X client took CLIPBOARD" || { fail "no client took CLIPBOARD"; cat /tmp/own1.out /tmp/xstart.out /run/Xossys.0.log; echo "clipboard.sh: finished"; exit 1; }
step 1 "clipboard"
xcliptest own PRIMARY "primary from X" 60 > /tmp/own2.out &
retry 40 grep -q owner /tmp/own2.out > /dev/null && ok "an X client took PRIMARY" || fail "no client took PRIMARY"
step 2 "primary"
# run.ts copies on the desktop: X's CLIPBOARD and PRIMARY are the server's now, holding it.
step 3 "desktop"
retry 40 grep -q cleared /tmp/own1.out > /dev/null && ok "the CLIPBOARD owner was told it lost it" || fail "the CLIPBOARD owner was not cleared: $(cat /tmp/own1.out)"
retry 40 grep -q cleared /tmp/own2.out > /dev/null && ok "the PRIMARY owner was told it lost it" || fail "the PRIMARY owner was not cleared: $(cat /tmp/own2.out)"
is CLIPBOARD UTF8_STRING "from the desktop: ü ✓" && ok "CLIPBOARD as UTF8_STRING is the desktop's text" || fail "CLIPBOARD as UTF8_STRING: $(xcliptest get CLIPBOARD UTF8_STRING)"
is PRIMARY UTF8_STRING "from the desktop: ü ✓" && ok "PRIMARY is the desktop's text too" || fail "PRIMARY: $(xcliptest get PRIMARY UTF8_STRING)"
is CLIPBOARD STRING "from the desktop: ü ?" && ok "as STRING it is Latin-1" || fail "CLIPBOARD as STRING: $(xcliptest get CLIPBOARD STRING)"
is CLIPBOARD TEXT "from the desktop: ü ✓" && ok "as TEXT (not all Latin-1) it is UTF-8" || fail "CLIPBOARD as TEXT: $(xcliptest get CLIPBOARD TEXT)"
targets=$(xcliptest get CLIPBOARD TARGETS)
case " $targets " in *" UTF8_STRING "*) case " $targets " in *" STRING "*) ok "TARGETS lists the text types" ;; *) fail "TARGETS: $targets" ;; esac ;; *) fail "TARGETS: $targets" ;; esac
is CLIPBOARD INTEGER "none" && ok "a target it does not have is refused" || fail "INTEGER: $(xcliptest get CLIPBOARD INTEGER)"
# A client that holds CLIPBOARD and then ends: what it held is still there to paste.
xcliptest own CLIPBOARD "short-lived" 1 > /tmp/own3.out
retry 40 is CLIPBOARD UTF8_STRING "short-lived" && ok "after its owner ended, CLIPBOARD still holds what it held" || fail "after the owner ended: $(xcliptest get CLIPBOARD UTF8_STRING)"
step 4 "ended"
for i in $(seq 600); do kill -0 $xs 2> /dev/null || break; sleep 0.1; done
kill -0 $xs 2> /dev/null && { fail "the server did not end when idle"; for p in /proc/[0-9]*; do echo "$p $(head -c 60 $p/cmdline | tr '\0' ' ') $(grep State $p/status)"; done; cat /run/Xossys.0.log; } || ok "the server ended once idle"
wait
echo "--- the server's log"; head -20 /run/Xossys.0.log
echo "clipboard.sh: finished"
