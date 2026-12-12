# The x2go test's script, run in bash inside OSSys by x2go.ts (which installs what it uses). There is no
# X2Go server: ssh is a stand-in (x2go-fake-ssh) answering the x2go* commands with canned text, and its
# -W connection is the far end's stand-in. Every check prints one "ok ..." or "FAIL ..." line; the last
# line is "x2go.sh: finished".
export PATH=/bin:/usr/bin DISPLAY=:1 HOME=/tmp/home FAKE=/tmp/x2go-fake X2GO_SSH=/usr/bin/x2go-fake-ssh
mkdir -p "$HOME"
ok() { echo "ok $*"; }
fail() { echo "FAIL $*"; }
expect() { local what="$1"; shift; if "$@"; then ok "$what"; else fail "$what"; fi; }
same() { # same "what" file expected-text: ok if the file holds exactly the text
  if [ "$(cat "$2" 2>/dev/null)" = "$3" ]; then ok "$1"; else fail "$1"; echo "  wanted:"; echo "$3" | sed 's/^/    /'; echo "  got:"; sed 's/^/    /' "$2" 2>/dev/null; fi
}
fresh() { rm -rf "$FAKE"; mkdir -p "$FAKE"; }
id=user-50-1764547200_stRxterm_dp24
cookie=0123456789abcdef0123456789abcdef

echo "--- list"
fresh
x2go -l user@server > /tmp/list.out 2>&1; st=$?
cat /tmp/list.out
expect "x2go -l succeeded" [ $st -eq 0 ]
expect "x2go -l shows the suspended session" grep -qE "^$id +50 +S +2026-11-30T23:00:00 +30001$" /tmp/list.out
expect "x2go -l shows the running one" grep -qE '^user-51-1764547300_stDXFCE_dp24 +51 +R ' /tmp/list.out
same "x2golistsessions ran over ssh, once" "$FAKE/calls" "exec user@server x2golistsessions"

echo "--- start (stand-in nxproxy)"
fresh
X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -p 2222 -v user@server xterm -fg red > /tmp/start.out 2> /tmp/start.err; st=$?
cat /tmp/start.out; sed 's/^/  stderr: /' /tmp/start.err
expect "x2go ended cleanly when the connection closed" [ $st -eq 0 ]
expect "it said which session and display" grep -qx "session $id on display 50" /tmp/start.out
same "x2gostartagent got geometry, link, pack, cache type, keyboard, session type, command (spaces as X2GO_SPACE_CHAR), clipboard" \
  "$FAKE/args.x2gostartagent" "$(printf '%s\n' x2gostartagent 1024x768 adsl 16m-jpeg-9 unix-kde-depth_24 us pc105/us 1 R xtermX2GO_SPACE_CHAR-fgX2GO_SPACE_CHARred none)"
expect "the agent was not listening twice: ssh -W was tried three times" [ "$(cat $FAKE/tunnels)" = 3 ]
expect "each try forwarded localhost:30001 (the graphics port) with ssh's port option" sh -c "[ \$(grep -c '^tunnel [123] localhost:30001 user@server$' $FAKE/calls) -eq 3 ] && grep -q '^option -p 2222' $FAKE/calls"
expect "the stand-in nxproxy ran with NX_COMMFD the session's connection (its line came back from the far end)" grep -qx 'reply=pong:ping' "$FAKE/nxproxy"
expect "nxproxy was started as the X server's side (-S)" grep -qx 'args -S' "$FAKE/nxproxy"
expect "NX_DISPLAY carries the root directory, session, cookie and the display" \
  grep -qx "NX_DISPLAY=nx/nx,root=/tmp/home/.x2go,id=$id,cookie=$cookie:50" "$FAKE/nxproxy"
expect "nxproxy kept DISPLAY (the local X server)" grep -qx 'DISPLAY=:1' "$FAKE/nxproxy"
expect "NX_COMMFD is a descriptor number" grep -qE '^NX_COMMFD=[0-9]+$' "$FAKE/nxproxy"
same "x2goruncommand got display, agent, session, sound port, command, no sound, session type" \
  "$FAKE/args.x2goruncommand" "$(printf '%s\n' x2goruncommand 50 4242 $id 30002 xtermX2GO_SPACE_CHAR-fgX2GO_SPACE_CHARred none R)"
expect "x2goruncommand ran under setsid, in the background" sh -c "grep -q '^exec user@server setsid x2goruncommand ' $FAKE/calls && grep -q '^ran in the background' $FAKE/calls"
expect "it said connected, then running" sh -c "grep -n 'x2go: connected to session' /tmp/start.err | cut -d: -f1 > /tmp/a; grep -n 'x2go: running' /tmp/start.err | cut -d: -f1 > /tmp/b; [ -s /tmp/a ] && [ -s /tmp/b ] && [ \$(cat /tmp/a) -lt \$(cat /tmp/b) ]"
expect "with -v nxproxy's own lines are on standard error" grep -q 'Info: Connection with remote proxy completed' /tmp/start.err
expect "the order on the server: start the agent, then run the command" sh -c "grep '^exec' $FAKE/calls | cut -d' ' -f3,4 | tr '\n' ' ' | grep -qx 'x2gostartagent 1024x768 setsid x2goruncommand '"

echo "--- a desktop session"
fresh
X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -d XFCE -g 1280x720 -k de -L lan -P 16m-png user@server > /tmp/desk.out 2> /tmp/desk.err; st=$?
expect "x2go -d ended cleanly" [ $st -eq 0 ]
same "x2gostartagent got the desktop's options" "$FAKE/args.x2gostartagent" \
  "$(printf '%s\n' x2gostartagent 1280x720 lan 16m-png unix-kde-depth_24 de pc105/de 1 D XFCE none)"
expect "x2goruncommand got XFCE and type D" sh -c "tail -3 $FAKE/args.x2goruncommand | tr '\n' ' ' | grep -qx 'XFCE none D '"
expect "without -v nxproxy's lines went to the session's log" grep -q 'Connection with remote proxy completed' "$HOME/.x2go/$id.log"
expect "and not to standard error" sh -c "! grep -q 'Info:' /tmp/desk.err"

echo "--- resume, suspend, terminate"
fresh
FAKE_RESUME=1 X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -v -r $id user@server > /tmp/resume.out 2> /tmp/resume.err; st=$?
cat /tmp/resume.out
expect "x2go -r ended cleanly" [ $st -eq 0 ]
same "x2goresume-session got the session and options" "$FAKE/args.x2goresume-session" \
  "$(printf '%s\n' x2goresume-session $id 1024x768 adsl 16m-jpeg-9 us pc105/us 0 none)"
expect "the graphics port came from gr_port= (31001)" grep -q '^tunnel 3 localhost:31001 user@server$' "$FAKE/calls"
expect "display and cookie came from x2golistsessions" grep -qx "NX_DISPLAY=nx/nx,root=/tmp/home/.x2go,id=$id,cookie=$cookie:50" "$FAKE/nxproxy"
expect "no x2goruncommand on resume" [ ! -e "$FAKE/args.x2goruncommand" ]
fresh
x2go -s $id user@server > /tmp/s.out 2>&1 && same "x2go -s ran x2gosuspend-session" "$FAKE/calls" "exec user@server x2gosuspend-session $id" || fail "x2go -s"
fresh
x2go -t $id user@server > /tmp/t.out 2>&1 && same "x2go -t ran x2goterminate-session" "$FAKE/calls" "exec user@server x2goterminate-session $id" || fail "x2go -t"
expect "x2go -t printed the server's answer" grep -qx "x2goterminate-session $id: done" /tmp/t.out
x2go -r "a b;c" user@server > /tmp/bad.out 2>&1; expect "a session name with shell characters is refused" [ $? -ne 0 ]
x2go -r user-99-0_stRx_dp24 user@server > /tmp/missing.out 2>&1; st=$?
expect "resuming a session the server does not list fails, saying so" sh -c "[ $st -ne 0 ] && grep -q 'no session user-99-0_stRx_dp24' /tmp/missing.out"

echo "--- in one window (-w), and one ssh login shared"
# (Leaving out the reads of the agent's log, "sh", which x2go -w makes while the session is up.)
calls_in_order() { sed -nE 's/^exec [^ ]+ (setsid )?([^ ]+).*/\2/p; s/^control ([^ ]+).*/control \1/p' "$FAKE/calls" | grep -vx sh > /tmp/order; }
fresh
FAKE_STAY=1 FAKE_XCLOSE=1 X2GO_XSERVER=/usr/bin/x2go-fake-xserver X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -w -g 800x600 user@server > /tmp/w.out 2> /tmp/w.err; st=$?
cat /tmp/w.out; sed 's/^/  stderr: /' /tmp/w.err
expect "x2go -w ended cleanly when its window was closed" [ $st -eq 0 ]
expect "its own X server: display :10, the session's size, ready on -displayfd, titled with user@host, standing as a window manager (-fill)" grep -qE '^args :10 -screen 800x600 -displayfd [0-9]+ -noreset -title X2Go: user@server -fill$' "$FAKE/xserver"
expect "nxproxy was given that display" grep -qx 'DISPLAY=:10' "$FAKE/nxproxy"
same "an xterm runs as a desktop session (D), so that its windows are in the one window" "$FAKE/args.x2gostartagent" \
  "$(printf '%s\n' x2gostartagent 800x600 adsl 16m-jpeg-9 unix-kde-depth_24 us pc105/us 1 D xterm none)"
expect "it said it was connected, on standard output" grep -qx "connected $id" /tmp/w.out
expect "the window closed (its server ended), and the session was suspended" sh -c "grep -qx closed $FAKE/xserver && grep -qx 'exec user@server x2gosuspend-session $id' $FAKE/calls"
calls_in_order
same "in order: start, run the command, suspend, then the shared connection told to stop" /tmp/order "$(printf '%s\n' x2gostartagent x2goruncommand x2gosuspend-session 'control stop')"
n=$(grep -cE '^(exec|tunnel|control)' "$FAKE/calls")
expect "every ssh ($n) shared one connection: ControlMaster=auto, ControlPath=/tmp/.x2go-<uid>/%C, ControlPersist=300" sh -c \
  "[ \$(grep -cx ControlMaster=auto $FAKE/ssh-options) -eq $n ] && [ \$(grep -cE '^ControlPath=/tmp/[.]x2go-[0-9]+/%C$' $FAKE/ssh-options) -eq $n ] && [ \$(grep -cx ControlPersist=300 $FAKE/ssh-options) -eq $n ]"
fresh
X2GO_XSERVER=/usr/bin/x2go-fake-xserver X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -w -F -N 'Work desk' -d XFCE user@server > /tmp/w2.out 2> /tmp/w2.err; st=$?
expect "when the session's connection ends by itself, x2go -w ends cleanly" [ $st -eq 0 ]
expect "-N: the window's title has the connection's name" grep -qE ' -title X2Go: Work desk( |$)' "$FAKE/xserver"
expect "and ends its X server (the window closes), suspending nothing" sh -c "grep -qx ended $FAKE/xserver && ! grep -q x2gosuspend-session $FAKE/calls"
expect "-F (the same as -w alone): its X server is told -fill" grep -qE '^args :10 .* -fill$' "$FAKE/xserver"
same "the agent is given the size itself, as X2Go's own client gives a window's size (never fullscreen)" "$FAKE/args.x2gostartagent" \
  "$(printf '%s\n' x2gostartagent 1024x768 adsl 16m-jpeg-9 unix-kde-depth_24 us pc105/us 1 D XFCE none)"
expect "at density 1 the agent is given no resolution" [ ! -e "$FAKE/env" ]
fresh
FAKE_STAY=1 FAKE_XCLOSE=1 X2GO_XSERVER=/usr/bin/x2go-fake-xserver X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -w -D 2 -g 800x600 user@server > /tmp/w4.out 2> /tmp/w4.err; st=$?
expect "-D 2: x2go -w ended cleanly" [ $st -eq 0 ]
expect "-D 2: its X server has twice the session's size each way, at density 2" grep -qE '^args :10 -screen 1600x1200 -displayfd [0-9]+ -noreset -title X2Go: user@server -density 2 -fill$' "$FAKE/xserver"
same "-D 2: the agent is told 96 x 2 dots to the inch (X2GODPI), and the screen's size in its own pixels" "$FAKE/env" "X2GODPI=192"
same "-D 2: ... with the rest as before" "$FAKE/args.x2gostartagent" \
  "$(printf '%s\n' x2gostartagent 1600x1200 adsl 16m-jpeg-9 unix-kde-depth_24 us pc105/us 1 D xterm none)"
fresh
FAKE_RESUME=1 FAKE_STAY=1 X2GO_XSERVER=/usr/bin/x2go-fake-xserver X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -w -r $id user@server > /tmp/w3.out 2>&1 & pid=$!
for i in $(seq 200); do grep -q '^connected' /tmp/w3.out && break; sleep 0.1; done
kill $pid; wait $pid; st=$?
calls_in_order
expect "x2go -w -r, ended by SIGTERM (as when X2Go quits): resumed, then suspended, the window closed, ended cleanly" sh -c \
  "[ $st -eq 0 ] && grep -qx ended $FAKE/xserver && [ \"\$(tr '\n' ' ' < /tmp/order)\" = 'x2golistsessions x2goresume-session x2gosuspend-session control stop ' ]"
fresh
# (A session in the agent's full-screen mode, as every session OSSys showed before 1.2.7 left it: x2go reads the agent's
# log once the session is up, and gives the agent's window the keystroke the log names (and its resize keystroke if it
# then does not follow its window). The stand-in X server takes no clients, so here it cannot, and x2go says so: as it
# never should with Xossys.)
printf '%s\n' 'Session: Starting session' '  fullscreen            : Ctrl+Shift+Alt+f' 'Session: Session started' \
  'resized to geometry [1600x1000] fullscreen [0]' 'Session: Resuming session' 'Session: Session resumed' 'resized to geometry [1600x1000] fullscreen [1]' > "$FAKE/agent-log"
FAKE_RESUME=1 FAKE_STAY=1 FAKE_XCLOSE=4 X2GO_XSERVER=/usr/bin/x2go-fake-xserver X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -w -g 800x600 -r $id user@server > /tmp/w5.out 2> /tmp/w5.err; st=$?
sed 's/^/  stderr: /' /tmp/w5.err
expect "-w -r, a session in full-screen mode: resumed at -g's size with -fill, never at the session's own" sh -c "[ $st -eq 0 ] && grep -qE '^args :10 -screen 800x600 .* -fill$' $FAKE/xserver"
expect "... x2go read the agent's log and, the X server taking no keystroke, said to type the one the log names" sh -c "grep -qx 'full-screen $id Ctrl+Shift+Alt+f' /tmp/w5.out && grep -q 'does not fill its window.*type Ctrl+Shift+Alt+f in its window' /tmp/w5.err"
fresh
printf '%s\n' 'Session: Resuming session' 'Session: Session resumed' 'resized to geometry [800x600] fullscreen [0]' > "$FAKE/agent-log"
FAKE_RESUME=1 FAKE_STAY=1 FAKE_XCLOSE=3 X2GO_XSERVER=/usr/bin/x2go-fake-xserver X2GO_NXPROXY=/usr/bin/x2go-fake-nxproxy x2go -w -g 800x600 -r $id user@server > /tmp/w6.out 2> /tmp/w6.err; st=$?
expect "-w -r, a session in window mode: resumed following its window, nothing typed" sh -c "[ $st -eq 0 ] && grep -q '^args :10 -screen 800x600 .* -fill$' $FAKE/xserver && ! grep -q full-screen /tmp/w6.out /tmp/w6.err"
fresh
X2GO_SHARE=0 x2go -s $id user@server > /dev/null 2>&1
expect "X2GO_SHARE=0: no shared connection" [ ! -e "$FAKE/ssh-options" ]

echo "--- failures"
fresh
FAKE_BROKEN=1 x2go user@server > /tmp/broken.out 2>&1; st=$?
cat /tmp/broken.out
expect "an x2gostartagent that fails is reported with its output" sh -c "[ $st -ne 0 ] && grep -q 'no free display' /tmp/broken.out"
expect "and no tunnel or nxproxy was started" [ ! -e "$FAKE/tunnels" ]
fresh
env -u DISPLAY x2go user@server > /tmp/nodisplay.out 2>&1; st=$?
expect "with no DISPLAY it refuses before any tunnel" sh -c "[ $st -ne 0 ] && grep -q 'no DISPLAY' /tmp/nodisplay.out && [ ! -e $FAKE/tunnels ]"

if [ -x /usr/bin/nxproxy ] && [ -x /bin/Xvfb ]; then
  echo "--- the real nxproxy (nx-libs port) on the socket pair"
  # (nxproxy looks for the X server's socket before anything else.)
  /bin/xstart :1 -screen 0 1024x768x24 -noreset > /tmp/xstart.out || { cat /tmp/xstart.out; fail "Xvfb started"; }
  server=$(cat /tmp/xvfb.pid)
  # A stand-in agent proxy's opening (version, the session's options, an empty list of caches): the
  # real nxproxy reads it through the third ssh -W (it speaks second), answers with its own
  # version and options, and the proxies have met. The stand-in then holds the line a while and closes it.
  fresh
  FAKE_FAR=nx FAKE_COOKIE=$cookie FAKE_HOLD=3 x2go -v user@server xterm -fg red > /tmp/nx.out 2> /tmp/nx.err; st=$?
  grep -E 'Warning|Error|PANIC|Info: Connection|x2go:' /tmp/nx.err | sed 's/^/  stderr: /' | head -12
  echo "  nxproxy's answer: $(tr -c '[:print:]' '.' < $FAKE/greeting 2>/dev/null)"
  expect "the real nxproxy said 'Connection with remote proxy completed'" grep -q 'Info: Connection with remote proxy completed' /tmp/nx.err
  expect "it answered the stand-in agent with its own version" grep -q '^NXPROXY-' "$FAKE/greeting"
  expect "nxproxy took NX_DISPLAY's options without complaint" sh -c "! grep -qiE 'unknown option|invalid|ignoring local|error.*option' /tmp/nx.err"
  expect "nxproxy found the X server (DISPLAY=:1)" grep -q 'for accessing DISPLAY=:1' /tmp/nx.err
  expect "x2go saw the proxies meet" grep -q 'x2go: connected to session' /tmp/nx.err
  same "and then asked for x2goruncommand" "$FAKE/args.x2goruncommand" \
    "$(printf '%s\n' x2goruncommand 50 4242 $id 30002 xtermX2GO_SPACE_CHAR-fgX2GO_SPACE_CHARred none R)"
  expect "when the far end closed, x2go said so and ended" grep -qE 'connection (to the server ended|closed)' /tmp/nx.err
  kill $server
fi
echo "x2go.sh: finished"
