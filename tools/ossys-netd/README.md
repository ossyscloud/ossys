# ossys-netd

A small program you run on your own computer so that OSSys, running in your browser, can open
real TCP and UDP connections and WebSockets, look up names and ping. A browser tab cannot do these things;
this helper does them for it, from your own network address. It is one Python file
(`ossys-netd.py`, Python 3.9 or later, standard library only) so you can read it before you
run it. The wire protocol is `PROTOCOL.md` beside it.

## What it lets a web page do, in plain words

It is a door from a web page into your network, so it is shut by default.

- It listens on `127.0.0.1` only. Other computers cannot reach it.
- A page may connect only from an allowed origin (`http://localhost:5173`, for development, and the
  site you use OSSys on, given with `--origin https://its.name`; never a wildcard). Browsers cannot fake this,
  so other websites you visit cannot use the helper. The `Host` header must also be a loopback
  name on the right port, which stops DNS-rebinding tricks.
- Even then, a page must send the pairing token in its first message, within 5 seconds. The token
  is 256 bits of randomness made on first run and kept in a file only you can read. Anything
  else that runs as you can read that file, and so can pair; the token is not a defence against
  your own programs.
- A page with the token can make this computer **connect out** to any host and port it can
  reach (your home network too, unless you run with `--no-private`), send UDP datagrams, look
  up names and send pings. Port 25 (mail) is refused so it cannot be a spam cannon.
- It can also open **WebSockets** (`ws:` and `wss:`) for OSSys's programs, to the same places
  and under the same rules, with headers of the program's choosing (an `Origin` among them, or
  none at all), which the browser alone cannot do.
- It cannot **listen** for incoming connections, read or write files, or run commands. There
  is no such operation in the protocol, and the program contains none (it does not even run
  `ping`: it uses the operating system's unprivileged ICMP sockets).
- It never writes payloads or the token to its log. It logs one line when a connection opens and
  one when it closes (time, destination, bytes each way), and a line for each refused attempt.
- When the page's WebSocket closes, everything opened for it is closed at once.

## Running it

    python3 ossys-netd.py --origin https://the.site.you.use

(`--origin` names the address of the site OSSys is served from, as the browser's address bar
shows it; without it only the development server, `http://localhost:5173`, may connect.)

On first run it makes the token and prints it:

    Pairing token (enter it in OSSys: Configure > Network):  ...

In OSSys, open Configure, the Network pane, and paste the token. Leave the address as
`ws://127.0.0.1:7677/ossys-net/1`. (Your browser may ask once whether the page may talk to
other apps on your computer; allow it.) Stop the helper with Ctrl-C.

The token is kept in `~/.config/ossys-netd/token` (Linux; `$XDG_CONFIG_HOME` is honoured),
`~/Library/Application Support/ossys-netd/token` (macOS) or `%APPDATA%\ossys-netd\token`
(Windows), made with mode 0600; the helper refuses a token file others can read. `--new-token`
replaces it (pair OSSys again); `--token-file PATH` keeps it elsewhere; `OSSYS_NETD_TOKEN`
in the environment supplies one instead of a file (for tests; it is not printed).

## Options

| Option | Meaning |
| --- | --- |
| `--port N` | Port to listen on (default 7677). |
| `--origin URL` | Allow another page origin, such as `https://example.org`. Repeatable. |
| `--allow-no-origin` | Accept connections that send no `Origin` (tests, non-browser clients). **Risky:** any program on this computer that has the token may then connect. Browsers always send `Origin`. |
| `--token-file PATH`, `--new-token`, `--no-print-token` | Where the token lives; replace it; do not print it (for services). |
| `--no-private` | Refuse loopback, private (RFC 1918), link-local, CGNAT and multicast destinations, after names are resolved. Use it for a relay shared with others. Off by default, since reaching your own network is a feature of the local helper. It also hides such addresses from RESOLVE. |
| `--deny-port LIST` | Also refuse these destination ports (comma list; 25 is always refused). |
| `--allow-port LIST` | Allow only these destination ports (replaces the deny list, so `--allow-port 25` would allow mail). |
| `--max-connections N` | Simultaneous WebSockets (default 4). |
| `--max-streams N` | Streams per WebSocket (default and maximum 256). |
| `--bind ADDRESS` | `127.0.0.1` (default) or `::1`. |
| `--listen-anywhere`, `--tls-cert`, `--tls-key` | Listen on a non-loopback address, for a relay other machines use. Refused without a certificate and key: a remote relay must be `wss://`. The `Host` check then only requires the right port. A remote relay is also not hardened for strangers: it has one shared token, no per-user limits and no accounting. |
| `-v` | Log more. |

## Pinging

ICMP echo uses the operating system's *unprivileged* ICMP datagram sockets. Nothing privileged
is ever tried, and no `ping` program is run. If the system refuses, the helper leaves `icmp` out of
the features it reports and answers ECHO with `unsupported`.

- Linux: works if `net.ipv4.ping_group_range` includes your group (many distributions allow
  everyone: `sysctl net.ipv4.ping_group_range` showing `0 2147483647`). To allow it:
  `sudo sysctl -w net.ipv4.ping_group_range="0 2147483647"`.
- macOS: works.
- Windows: not supported (Python has no unprivileged echo there); TCP, UDP and names work.

## Running it at login

- Linux: a systemd user unit (`~/.config/systemd/user/ossys-netd.service`) with
  `ExecStart=/usr/bin/python3 /path/to/ossys-netd.py --no-print-token`, then
  `systemctl --user enable --now ossys-netd`. Read the token from the token file.
- macOS: a launch agent in `~/Library/LaunchAgents` running the same command line.
- Windows: a Task Scheduler task at logon running `pythonw.exe ossys-netd.py --no-print-token`.

## As the site's relay (`--tickets`)

On the server OSSys is served from, behind a sign-in gate, the same program is the site's relay for the accounts
the gate allows networking (the protocol's "Tickets" in PROTOCOL.md). It listens
behind the web server's `/relay` (on 127.0.0.1, or a Unix socket with `--unix-socket`), and:

- opens a session only for a **ticket** the gate signed (two minutes to use it; the key is the gate's and its own,
  `--ticket-key-file`; without it, the file `ticket-key` in `$CREDENTIALS_DIRECTORY`, where systemd puts a
  service's credentials), never for the pairing token;
- holds each account to its limits from the ticket: connections at once (all its WebSockets together), bytes a day
  (UTC, both ways), and four WebSockets at once (`--sessions-per-account`); past the day's bytes every session of the
  account ends, saying why, until midnight UTC;
- refuses what is not the public internet (as `--no-private`, and also CGNAT, reserved and documentation ranges, the
  clouds' metadata services, IPv6 that carries such an IPv4 address, NAT64), this server's own addresses
  (`--own-address`, repeatable) and port 25, after every name lookup;
- binds each UDP stream to a port it chooses, never the one asked for, and lets through only datagrams from an address
  and port the stream has sent to (at most 64 remembered a stream, each for 180 s after its last datagram), as a NAT
  would, so nothing outside reaches in;
- reports each connection opened, refused and closed (destination, bytes, how long) and each account's bytes every
  minute to the gate's Unix socket (`--report-socket`), which may log them; and drops an account when the
  gate says so through its own Unix socket (`--control-socket`). Both are opened with a secret (`--report-secret-file`;
  without it, the file `relay-report` in `$CREDENTIALS_DIRECTORY`);
- takes the client's address from the web server's `X-Forwarded-For` (`--trust-forwarded`), and allows only the
  `--origin` given (the site's).

The ticket and the reports are described in PROTOCOL.md, "Tickets".

## Limits

- Outgoing connections only. No `listen`/`accept`.
- One WebSocket message is at most 65541 bytes (a 5-byte header and 65536 bytes); a TCP stream
  has 256 KiB of credit each way, so a fast transfer needs the client to hand out credit promptly.
- UDP sockets bind to all interfaces on the port the page asks for (0: any), as any program's
  would, so other machines can send datagrams to them while they are open (not with `--tickets`:
  see above). Datagrams the relay cannot keep up with are dropped.
- IPv6 link-local addresses given as raw bytes carry no scope and so usually cannot be reached;
  names that resolve to them work.
- Tested on Linux. macOS and Windows code paths follow the Python documentation but have not
  been run.

## Tests

    cd tools/ossys-netd && python3 -B -m unittest -v

Standard library only; the tests start the helper on a loopback port and use a small WebSocket
client written in the test file.
