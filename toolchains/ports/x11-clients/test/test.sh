# The X client test's script, run in bash inside OSSys by run.ts (which installs everything it uses).
# Every check prints one "ok ..." or "FAIL ..." line; the last line is "test.sh: finished".
export DISPLAY=:1 PATH=/bin:/usr/bin
ok() { echo "ok $*"; }
fail() { echo "FAIL $*"; }
expect() { # expect "what" command...: ok if the command succeeds
  local what="$1"; shift
  if "$@"; then ok "$what"; else fail "$what"; fi
}
# retry N command...: runs the command up to N times, a quarter of a second apart, until it succeeds;
# shows the last run's output.
retry() {
  local n="$1" i; shift
  for i in $(seq "$n"); do "$@" > /tmp/retry.out 2>&1 && { cat /tmp/retry.out; return 0; }; sleep 0.25; done
  cat /tmp/retry.out; return 1
}

# The fonts of the xfonts port first, then the server's own built-in "fixed" and "cursor".
/bin/xstart :1 -screen 0 1280x800x24 -noreset -fp /usr/share/fonts/X11/misc,built-ins > /tmp/xstart.out || { cat /tmp/xstart.out; fail "Xvfb started"; echo "test.sh: finished"; exit 1; }
server=$(cat /tmp/xvfb.pid)
ok "Xvfb started (pid $server): $(grep server-start /tmp/xstart.out)"

echo "--- xdpyinfo"
if xdpyinfo > /tmp/dpyinfo.txt 2>&1; then ok "xdpyinfo ran ($(wc -l < /tmp/dpyinfo.txt) lines)"; else fail "xdpyinfo: $(head -3 /tmp/dpyinfo.txt)"; fi
grep -E '^(name of display|version number|vendor string|vendor release number|X.Org version|number of extensions|default screen number|number of screens)|^  (dimensions|resolution|depth of root window):' /tmp/dpyinfo.txt
expect "xdpyinfo reports the screen 1280x800" grep -q 'dimensions: *1280x800 pixels' /tmp/dpyinfo.txt
expect "xdpyinfo lists RENDER, XInputExtension, XKEYBOARD, XTEST" sh -c "grep -q '    RENDER' /tmp/dpyinfo.txt && grep -q '    XInputExtension' /tmp/dpyinfo.txt && grep -q '    XKEYBOARD' /tmp/dpyinfo.txt && grep -q '    XTEST' /tmp/dpyinfo.txt"
expect "xdpyinfo -ext XTEST describes it" sh -c "xdpyinfo -ext XTEST 2>&1 | grep -q 'XTEST version'"

echo "--- xsetroot"
xsetroot -solid '#336699'; xcheck rootpixel 640 790 336699
xsetroot -solid SteelBlue; xcheck rootpixel 640 790 4682b4
xsetroot -cursor_name left_ptr && ok "xsetroot -cursor_name left_ptr (the cursor font)" || fail "xsetroot -cursor_name"

echo "--- xclock before a window manager"
xclock -geometry 160x160+40+60 -update 1 > /tmp/xclock.log 2>&1 &
xcheck wait xclock 60
xcheck unframed xclock
retry 20 xcheck drawn xclock 20

echo "--- twm"
twm -f /tmp/twmrc > /tmp/twm.log 2>&1 &
twm_pid=$!
retry 80 xcheck framed xclock || { echo "twm said:"; cat /tmp/twm.log; }

echo "--- more clients under twm"
xclock -digital -title digital -update 1 -geometry +300+60 > /tmp/digital.log 2>&1 &
xeyes -geometry 240x160+40+420 > /tmp/xeyes.log 2>&1 &
xev -geometry 220x220+700+420 > /tmp/xev.out 2>&1 &
for w in digital xeyes "Event Tester"; do
  xcheck wait "$w" 60
  retry 80 xcheck framed "$w"
done
retry 20 xcheck drawn digital 20 || cat /tmp/digital.log
retry 20 xcheck drawn xeyes 100 || cat /tmp/xeyes.log

echo "--- things change"
xcheck save digital /tmp/digital.px
retry 12 xcheck changed digital /tmp/digital.px
xcheck pointer 1200 40
sleep 0.5
xcheck save xeyes /tmp/xeyes.px
xcheck pointer 60 780
retry 12 xcheck changed xeyes /tmp/xeyes.px

echo "--- xev hears input (XTEST)"
xcheck pointer 810 540
xcheck key a
retry 20 grep -q 'KeyPress event' /tmp/xev.out && ok "xev saw a KeyPress" || fail "xev saw no KeyPress"
expect "xev decoded the key as a" grep -q 'keysym 0x61, a)' /tmp/xev.out
expect "xev decoded the key's text" grep -q 'XLookupString gives 1 bytes: (61) "a"' /tmp/xev.out
expect "xev saw the pointer move" grep -q 'MotionNotify event' /tmp/xev.out
grep -m 3 -A2 'KeyPress event' /tmp/xev.out | head -6

echo "--- xterm (a shell on a pseudo-terminal)"
if [ -x /usr/bin/xterm ]; then
  # In the default locale (C.UTF-8) and with its default font: xterm asks for the ISO 10646 font of
  # "fixed", which only the xfonts port has.
  echo "locale: LANG=${LANG-} LC_ALL=${LC_ALL-} LC_CTYPE=${LC_CTYPE-}"
  xterm -report-fonts -geometry 60x10+300+250 -title term -e /bin/bash --norc > /tmp/xterm.log 2>&1 &
  xcheck wait term 60 || cat /tmp/xterm.log
  retry 80 xcheck framed term
  xcheck pointer 420 330
  sleep 1
  xcheck type "mkdir /tmp/typed"
  retry 40 test -e /tmp/typed && ok "the shell in xterm ran what was typed" || { fail "the shell in xterm ran nothing"; cat /tmp/xterm.log; }
  retry 20 xcheck drawn term 5   # two prompts and a command in 60x10 cells: about 1 %
  expect "xterm said nothing against its fonts" sh -c "! grep -qiE 'BadFont|BadName|cannot|unable' /tmp/xterm.log"
  expect "xterm drew with the ISO 10646 6x13" grep -qi 'semicondensed--13-120-75-75-c-60-iso10646-1' /tmp/xterm.log
  grep -E 'fNorm|fBold' /tmp/xterm.log | head -2
fi

echo "--- fonts (the xfonts port)"
for f in /tmp/xclock.log /tmp/digital.log /tmp/xeyes.log /tmp/twm.log; do
  expect "no missing charsets in $f" sh -c "! grep -q 'Missing charsets' $f"
done
expect "twm opened its fonts" sh -c "! grep -q 'unable to open' /tmp/twm.log"

echo "--- twm starts a program (fork and exec)"
xcheck key F1
xcheck wait forked 60
retry 80 xcheck framed forked

echo "--- xwininfo, xprop, xwd"
xwininfo -root -tree > /tmp/tree.txt 2>&1
grep -E '"(xclock|digital|xeyes|Event Tester)"' /tmp/tree.txt | sed 's/^ */  /'
n=$(grep -cE '^ {8,}0x[0-9a-f]+ "(xclock|digital|xeyes|Event Tester)"' /tmp/tree.txt)
[ "$n" -ge 4 ] && ok "xwininfo -tree shows the four clients nested in twm's frames ($n)" || fail "xwininfo -tree: $n clients nested"
xwininfo -name xeyes > /tmp/xwininfo.txt 2>&1 && grep -E 'Absolute upper-left|Width|Height|Map State' /tmp/xwininfo.txt
expect "xwininfo -name xeyes is viewable" grep -q 'Map State: IsViewable' /tmp/xwininfo.txt
xprop -name xclock WM_CLASS > /tmp/xprop.txt 2>&1; cat /tmp/xprop.txt
expect "xprop reads WM_CLASS" grep -q 'WM_CLASS(STRING) = "xclock", "XClock"' /tmp/xprop.txt
xwd -root -silent -out /tmp/root.xwd 2>/tmp/xwd.err
size=$(stat -c %s /tmp/root.xwd 2>/dev/null || echo 0)
[ "$size" -gt 4000000 ] && ok "xwd -root wrote $size bytes" || fail "xwd -root wrote $size bytes: $(cat /tmp/xwd.err)"

echo "--- xauth"
rm -f /tmp/xauth
xauth -f /tmp/xauth add :1 MIT-MAGIC-COOKIE-1 00112233445566778899aabbccddeeff 2>&1
xauth -f /tmp/xauth add ossys/unix:7 MIT-MAGIC-COOKIE-1 ffeeddccbbaa99887766554433221100 2>&1
xauth -f /tmp/xauth list > /tmp/xauth.txt 2>&1; cat /tmp/xauth.txt
expect "xauth list shows the cookie for :1" grep -qE '/unix:1 +MIT-MAGIC-COOKIE-1 +00112233445566778899aabbccddeeff' /tmp/xauth.txt
expect "xauth list shows two entries" sh -c '[ "$(wc -l < /tmp/xauth.txt)" -eq 2 ]'
xauth -f /tmp/xauth remove :1 2>&1
expect "xauth remove left one entry" sh -c '[ "$(xauth -f /tmp/xauth list | wc -l)" -eq 1 ]'
xauth -f /tmp/xauth nextract - ossys/unix:7 > /tmp/xauth.n 2>&1; cat /tmp/xauth.n
expect "xauth nextract gives the entry in numeric form" grep -q 'ffeeddccbbaa99887766554433221100' /tmp/xauth.n

echo "--- xkbcomp"
# The server's keymap, read from the server over XKB; the prebuilt keymap it loaded; the same keymap
# compiled here from source. Their keycodes must agree.
section() { sed -n "/^$1/,/^};/p" "$2"; }
xkbcomp -w 0 :1 /tmp/server.xkb 2>&1 && ok "xkbcomp read the server's keymap ($(wc -c < /tmp/server.xkb) bytes)" || fail "xkbcomp :1"
xkbcomp -w 0 -xkb /usr/share/X11/xkb/compiled/ossys.xkm /tmp/prebuilt.xkb 2>&1 && ok "xkbcomp decompiled the prebuilt keymap" || fail "xkbcomp -xkb ossys.xkm"
xkbcomp -w 0 -xkm /tmp/ossys.xkb /tmp/new.xkm 2>&1 && ok "xkbcomp compiled the US keymap from source ($(wc -c < /tmp/new.xkm) bytes)" || fail "xkbcomp -xkm ossys.xkb"
xkbcomp -w 0 -xkb /tmp/new.xkm /tmp/new.xkb 2>&1 || fail "xkbcomp -xkb new.xkm"
for f in prebuilt server new; do section xkb_keycodes /tmp/$f.xkb | grep -v '^xkb_keycodes' > /tmp/$f.kc; echo "  $f keycodes: $(grep -c '=' /tmp/$f.kc) lines, $(sha256sum < /tmp/$f.kc | cut -c1-16)"; done
diff_section() { [ -s /tmp/a.sec ] && [ "$(sha256sum < /tmp/a.sec)" = "$(sha256sum < /tmp/b.sec)" ]; }
expect "the new keymap's keycodes equal the prebuilt one's" sh -c '[ -s /tmp/new.kc ] && [ "$(sha256sum < /tmp/new.kc)" = "$(sha256sum < /tmp/prebuilt.kc)" ]'
expect "the server's keycodes equal the prebuilt one's" sh -c '[ -s /tmp/server.kc ] && [ "$(sha256sum < /tmp/server.kc)" = "$(sha256sum < /tmp/prebuilt.kc)" ]'
for sec in xkb_types xkb_compatibility xkb_symbols; do
  section $sec /tmp/new.xkb > /tmp/a.sec; section $sec /tmp/prebuilt.xkb > /tmp/b.sec
  diff_section && ok "$sec of the new keymap equals the prebuilt one's ($(wc -l < /tmp/a.sec) lines)" || echo "info $sec differs ($(wc -l < /tmp/a.sec) and $(wc -l < /tmp/b.sec) lines)"
done
expect "xkbcomp loaded the new keymap into the server" xkbcomp -w 0 /tmp/new.xkm :1

echo "--- the end"
kill %xclock %twm %xeyes %xev 2>/dev/null; kill $(jobs -p) 2>/dev/null
for f in /tmp/xclock.log /tmp/digital.log /tmp/xeyes.log /tmp/xterm.log /tmp/twm.log; do [ -s $f ] && { echo "$f:"; head -5 $f; }; done
kill $server
for i in $(seq 100); do [ -e /proc/$server/status ] || break; sleep 0.05; done
[ -e /proc/$server/status ] && fail "the server did not end" || ok "the server ended"
echo "test.sh: finished"
