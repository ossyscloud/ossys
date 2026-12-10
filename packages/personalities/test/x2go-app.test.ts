// !X2Go's helpers (packages/apps/Internet/!X2Go/x2golib.py): connections checked, saved and read back, x2go's argument
// lists for each kind of session, and x2go -l's table read with hostile rows in it, run by Python on the whole stack in
// Node. No server is contacted: nothing here runs x2go.
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

let s: Stack;

beforeAll(async () => {
  if (!pythonBuilt) return;
  const files = pythonFiles();
  files["apps/Internet/!X2Go/x2golib.py"] = new URL("../../apps/Internet/!X2Go/x2golib.py", import.meta.url);
  s = await bootStack(files);
}, 120_000);

async function python(script: string, timeout = 120_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`import sys\nsys.path.insert(0, "/apps/Internet/!X2Go")\nimport x2golib as x\n${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", timeout);
}

describe.skipIf(!pythonBuilt)("!X2Go's helpers", () => {
  it("checks what was typed, and saves and reads back connections, leaving out what is not right", async () => {
    expect(await python(String.raw`
import json, os, stat
good = {"name": " Work ", "host": "x2go.example.org", "user": "user", "port": "2222", "type": "XFCE", "command": "ignored",
        "size": "Fit the desktop", "layout": "gb", "link": "lan", "key": "/home/.ssh/id_dropbear"}
c, wrong = x.check(good)
print(wrong, c["name"], c["port"], c["size"], c["command"] == "")
for bad in ({"host": "-oProxyCommand=evil"}, {"user": "-l"}, {"user": "a b"}, {"port": "0"}, {"port": "x"}, {"type": "Nope"},
            {"type": "Custom command", "command": ""}, {"type": "Custom command", "command": "a\nb"}, {"size": "99x99"},
            {"layout": "us; rm"}, {"link": "fast"}, {"key": "relative/key"}, {"name": ""}, {"name": "Work"}):
    print(sorted(bad), len(x.check(dict(good, **bad), others=["Work"] if bad.get("name") == "Work" else [])[1]))
custom, wrong = x.check(dict(good, name="App", type="Custom command", command="firefox --new-window", size="1024x768", key=""))
print(wrong, custom["command"], custom["size"])
path = "/home/.x2go/connections.json"
x.save([c, custom], path)
print(oct(stat.S_IMODE(os.stat(path).st_mode)), [k["name"] for k in x.load(path)[0]], x.load(path)[0] == [c, custom])
data = json.load(open(path))
data["connections"] += [{"name": "<b>", "host": "h", "user": "-x"}, "not a dict", {"name": ["list"]}, dict(good, name="App")]
json.dump(data, open(path, "w"))
conns, dropped = x.load(path)
print([k["name"] for k in conns], dropped)
open(path, "w").write("{not json")
print(x.load(path), x.load("/home/none.json"))
`)).toBe(`[] Work 2222 fit True
['host'] 1
['user'] 1
['user'] 1
['port'] 1
['port'] 1
['type'] 1
['command', 'type'] 1
['command', 'type'] 1
['size'] 1
['layout'] 1
['link'] 1
['key'] 1
['name'] 1
['name'] 1
[] firefox --new-window 1024x768
0o600 ['Work', 'App'] True
['Work', 'App'] 4
([], 1) ([], 0)
`);
  }, 120_000);

  it("gives x2go an argument list for each kind of session, and for listing, resuming, suspending and ending", async () => {
    expect(await python(String.raw`
base = {"name": "n", "host": "x2go.example.org", "user": "user", "port": 22, "size": "1024x768", "layout": "us", "link": "adsl", "key": ""}
for label, how, what, runs in x.SESSION_TYPES:
    c, wrong = x.check(dict(base, type=label, command="my program --flag" if label == x.CUSTOM else ""))
    assert not wrong, wrong
    print(label, "|", x.connect_argv(c))
c, _ = x.check(dict(base, type="KDE", port=2200, key="/home/k", size="fit"))
print(x.connect_argv(c, (1280, 656)))
print(x.list_argv(c))
print(x.resume_argv(c, "user-50-1764547200_stDXFCE_dp24", (1280, 656)))
print(x.suspend_argv(c, "user-50-1764547200_stDXFCE_dp24"))
print(x.terminate_argv(c, "user-50-1764547200_stDXFCE_dp24"))
print(x.in_window(c, ["/bin/x2go", "user@x2go.example.org"]), x.in_window(c, ["/bin/x2go", "user@x2go.example.org"], x.density("2")))
print([x.density(d, f) for d, f in (("1", None), ("1.25", None), ("1.5", None), ("2.25", None), ("3", "1"), ("9", None), ("", None))])
for sid in ("", "-x", "a b", "a;rm", "a'b", "$(id)"):
    try:
        x.terminate_argv(c, sid); print("accepted", repr(sid))
    except ValueError:
        print("refused", repr(sid))
`)).toBe(`Terminal (xterm) | ['/bin/x2go', '-g', '1024x768', '-k', 'us', '-L', 'adsl', 'user@x2go.example.org', 'xterm']
XFCE | ['/bin/x2go', '-g', '1024x768', '-k', 'us', '-L', 'adsl', '-d', 'XFCE', 'user@x2go.example.org']
MATE | ['/bin/x2go', '-g', '1024x768', '-k', 'us', '-L', 'adsl', '-d', 'MATE', 'user@x2go.example.org']
LXDE | ['/bin/x2go', '-g', '1024x768', '-k', 'us', '-L', 'adsl', '-d', 'LXDE', 'user@x2go.example.org']
KDE | ['/bin/x2go', '-g', '1024x768', '-k', 'us', '-L', 'adsl', '-d', 'KDE', 'user@x2go.example.org']
Custom command | ['/bin/x2go', '-g', '1024x768', '-k', 'us', '-L', 'adsl', 'user@x2go.example.org', 'my program --flag']
['/bin/x2go', '-g', '1272x616', '-k', 'us', '-L', 'adsl', '-p', '2200', '-i', '/home/k', '-d', 'KDE', 'user@x2go.example.org']
['/bin/x2go', '-p', '2200', '-i', '/home/k', '-l', 'user@x2go.example.org']
['/bin/x2go', '-g', '1272x616', '-k', 'us', '-L', 'adsl', '-p', '2200', '-i', '/home/k', '-r', 'user-50-1764547200_stDXFCE_dp24', 'user@x2go.example.org']
['/bin/x2go', '-p', '2200', '-i', '/home/k', '-s', 'user-50-1764547200_stDXFCE_dp24', 'user@x2go.example.org']
['/bin/x2go', '-p', '2200', '-i', '/home/k', '-t', 'user-50-1764547200_stDXFCE_dp24', 'user@x2go.example.org']
['/bin/x2go', '-w', '-F', '-N', 'n', 'user@x2go.example.org'] ['/bin/x2go', '-w', '-F', '-D', '2', '-N', 'n', 'user@x2go.example.org']
[1, 1, 2, 2, 1, 4, 1]
refused ''
refused '-x'
refused 'a b'
refused 'a;rm'
refused "a'b"
refused '$(id)'
`);
  }, 120_000);

  it("reads x2go -l's table, leaving out rows of any other shape, and escapes what it shows", async () => {
    expect(await python(String.raw`
text = (b"SESSION                                      DISPLAY STATE  CREATED             PORT\n"
        b"user-50-1764547200_stRxterm_dp24             50      S      2026-11-30T23:00:00 30001\n"
        b"user-51-1764547300_stDXFCE_dp24              51      R      2026-11-30T23:01:40 30011\n"
        b"<script>alert(1)</script>                    52      S      2026-11-30T23:01:40 30021\n"
        b"user-53 with spaces                          53      S      2026-11-30T23:01:40 30031\n"
        b"user-54                                      54      X      2026-11-30T23:01:40 30041\n"
        b"user-55                                      5a      S      2026-11-30T23:01:40 30051\n"
        b"-user-56                                     56      S      2026-11-30T23:01:40 30061\n"
        b"user-57                                      57      S      <b>now</b>          30071\n"
        b"user-58\x1b[2J                               58      S      2026-11-30T23:01:40 30081\n"
        b"\xff\xfe garbage\n\n")
sessions, odd = x.parse_list(text)
for s in sessions: print(s)
print(odd)
print(x.parse_list("no sessions\n"))
print(x.esc("<img src=x onerror=alert(1)> \"q\" 'a' \x1b[31m ‮evil"))
print(x.missing({"key": "/home/none"}, "connect", relay=False, exists=lambda p: False, environ={}))
print(x.missing({"key": ""}, "list", relay=True, exists=lambda p: True, environ={}))
print(x.missing({"key": ""}, "connect", relay=False, exists=lambda p: True, which=lambda p: "/tmp/" + p, environ={"X2GO_SSH": "fake-ssh", "X2GO_NXPROXY": "fake-nx"}))
`)).toBe(`{'id': 'user-50-1764547200_stRxterm_dp24', 'display': '50', 'state': 'S', 'created': '2026-11-30T23:00:00', 'port': '30001'}
{'id': 'user-51-1764547300_stDXFCE_dp24', 'display': '51', 'state': 'R', 'created': '2026-11-30T23:01:40', 'port': '30011'}
8
([], 0)
&lt;img src=x onerror=alert(1)&gt; &quot;q&quot; &#x27;a&#x27; �[31m �evil
['The x2go program (/bin/x2go) is not in this system.', 'ssh (/bin/ssh) is not in this system.', 'X2Go reaches the server over ssh, which needs the ossys-netd helper running on your computer: start it, and see Configure > Network (netstatus says what the network uses now).', "nxproxy (/usr/bin/nxproxy), which shows the session's windows here, is not in this system.", 'The ssh key file /home/none does not exist. /home is emptied when this page reloads, so a key kept there has to be made or copied again each session; or leave the key out and give the password.']
[]
[]
`);
  }, 120_000);
});
