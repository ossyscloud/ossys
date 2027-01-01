# The network relay protocol, version 1

What OSSys (the Net module, in a worker of its own) and a relay say to each other. The relay is
`ossys-netd`, the helper a user runs on their own machine, or the same program run as the site's
relay beside a sign-in gate (`--tickets`); both speak this.

## Connection

- A WebSocket to `ws://127.0.0.1:7677/ossys-net/1` (the helper's default) or to a `wss://`
  address set in Configure. Messages are binary. Text messages are an error.
- The relay checks the `Origin` header against its list of allowed origins before it accepts
  the WebSocket, and refuses others with HTTP 403.
- The first message must be HELLO, within 5 seconds. Until WELCOME has been sent the relay
  acts on nothing else. A wrong token gets ERROR (code `auth`) and the connection is closed.
  Tokens are compared in constant time.

## Frames

Every message is one frame:

    byte 0      operation
    bytes 1-4   stream number, unsigned, little-endian (0 where there is none)
    bytes 5-    payload, at most 65536 bytes

Stream numbers are chosen by OSSys, from 1, and may be reused after CLOSED. At most 256 are
open at once. All integers are little-endian.

An **address** is: one byte of kind (4: four bytes of IPv4 follow; 6: sixteen bytes of IPv6;
0: a host name follows as one byte of length and that many bytes of UTF-8), then the bytes.

### From OSSys to the relay

| Op | Name | Payload | Answer |
|---|---|---|---|
| 0x01 | HELLO | u8 protocol version (1), then the token as UTF-8 | WELCOME or ERROR |
| 0x02 | OPEN_TCP | u16 port, address | OPENED or ERROR |
| 0x03 | OPEN_UDP | u16 local port to bind (0: any; the site's relay always binds 0), u8 family (4 or 6) | OPENED or ERROR |
| 0x04 | DATA | TCP: the bytes. UDP: u16 port, address, then the datagram. WebSocket: a flag byte (0x01 binary, else text; 0x02 more of this message follows), then the bytes | none |
| 0x05 | CLOSE | none: the stream is finished with | CLOSED |
| 0x06 | SHUTDOWN | none: no more will be sent on this TCP stream (half close) | none |
| 0x07 | CREDIT | u32: this many more bytes may be sent to OSSys on the stream | none |
| 0x08 | RESOLVE | u8 family wanted (0: either, 4, 6), then the name as UTF-8. The stream number is the request's own and names nothing else | RESOLVED or ERROR |
| 0x09 | ECHO | address, u16 timeout in ms, u16 sequence, u16 bytes of data to carry. The stream number is the request's own | ECHOED or ERROR |
| 0x0A | OPEN_WS | UTF-8 JSON: `{"url": "ws://..." or "wss://...", "protocols": [...], "headers": [[name, value], ...]}` (a program's WebSocket) | WS_OPENED or ERROR |
| 0x0B | WS_CLOSE | u16 close code, then the reason as UTF-8 (at most 123 bytes): the closing handshake | WS_CLOSED, then CLOSED |

### From the relay to OSSys

| Op | Name | Payload |
|---|---|---|
| 0x81 | WELCOME | UTF-8 JSON: `{"version":1,"name":"ossys-netd 0.5","features":["tcp","udp","dns","websocket","icmp"]}` (only what this relay can do); the site's relay adds `"limits": {"connections": n, "bytes-day": n, "used-today": n}` |
| 0x82 | OPENED | u16 local port, address (the local end; kind 4 with zeros if unknown) |
| 0x84 | DATA | as DATA above (for UDP, the port and address are the sender's) |
| 0x85 | CLOSED | u16 error code (0: closed in the ordinary way). The stream number is free again |
| 0x86 | EOF | none: the other end of a TCP stream will send no more |
| 0x87 | CREDIT | u32: this many more bytes may be sent to the relay on the stream |
| 0x88 | RESOLVED | u8 count, then that many addresses (kind 4 or 6) |
| 0x89 | ECHOED | u32 round trip in microseconds, u8 time-to-live of the reply (0 if not known), address that answered |
| 0x8A | WS_OPENED | UTF-8 JSON: `{"protocol": "...", "extensions": ""}`, what the server chose |
| 0x8B | WS_CLOSED | u16 close code (1005: none given; 1006: the connection went without a close), u8 1 if the closing handshake was finished, then the reason as UTF-8. After every DATA of the stream; CLOSED follows |
| 0x8F | ERROR | u16 error code, then a message for people as UTF-8. For stream 0 the connection then closes; for a stream, that request failed and the stream (if it was being opened) is not open |

### WebSockets for programs (relays whose WELCOME has "websocket")

The relay opens the WebSocket as a client: the opening handshake with `protocols` offered and `headers` added (no
Origin unless one is among them; never the handshake's own headers: Host, Connection, Upgrade, Sec-WebSocket-*,
Content-Length, Transfer-Encoding, which are `invalid`), TLS for `wss:`, the same policy as a TCP stream's (ports,
private addresses). A server that answers with anything but 101, a wrong accept key, an extension, or a subprotocol
not offered is `refused`. Messages go each way as DATA, in pieces that fit a frame, each with its flag byte; a message
is at most 16 MiB (a larger one from the server closes with 1009). The relay sends what OSSys gives it to the server as
fragments, one a piece, and answers pings itself. Credit is as for TCP (the flag byte counts), so a slow reader in
OSSys stops the relay reading from the server. When the WebSocket ends, whoever began it, the relay sends WS_CLOSED
and then CLOSED; a server that does not answer a close within 5 seconds is cut off (1006). CLOSE drops it at once.

## Tickets: the site's relay

Run beside a sign-in gate (`ossys-netd --tickets`, reached by pages at `wss://<site>/relay`), the relay knows no
pairing token. The HELLO's token is instead a **ticket** the gate signed for a signed-in account that is allowed
networking (`GET /gate/api/relay-ticket`, answered with `{"ticket", "url", "expires"}`; 403 for an account without
networking, 404 where the site has no relay). The Net module asks for a new one before each connection: a ticket opens
the relay for two minutes from when it was made, and the connection then lasts as long as the WebSocket.

    t1.<payload>.<mac>

`payload` is base64url (no padding) of UTF-8 JSON; `mac` is base64url of HMAC-SHA256, under a key the gate and the
relay share (not the gate's session key), of `t1.<payload>`; it is compared in constant time. The JSON:

| Field | Meaning |
|---|---|
| `u`, `l` | the account's id and login name |
| `c` | connections it may have open at once (TCP, UDP and WebSocket streams, over all its WebSockets to the relay) |
| `b` | bytes it may move a day (UTC), both ways together |
| `used`, `day` | what the gate knows it has moved on `day` (YYYY-MM-DD, UTC) so far |
| `x` | when the account stops working (ms since 1970), or null |
| `iat`, `exp` | when the ticket was made, and until when it may open the relay (ms) |
| `n` | a nonce |

A ticket that is not good (shape, signature, expiry) gets ERROR `auth`; an account the relay will not take (expired,
its day's bytes used up, already holding four WebSockets to it, or dropped by the gate since the ticket was made) gets
ERROR `denied` with the reason; either way the connection then closes. An OPEN beyond the account's connections gets
ERROR `too-many` saying so. When the account's bytes for the day run out, or the gate drops the account (disabled,
removed, expired, networking taken away, its sessions all ended), the relay sends ERROR `denied` on stream 0 with the
reason and closes the WebSocket, ending every stream it carried. The site's relay always refuses private, loopback,
link-local, CGNAT (100.64.0.0/10), multicast, unspecified, reserved and documentation addresses, the cloud metadata
services (169.254.169.254, fd00:ec2::254 and their like), IPv6 addresses carrying a refused IPv4 one (mapped, 6to4,
Teredo; NAT64 is refused whole), the server's own addresses (`--own-address`) and port 25, after name resolution and
for every address tried.

A UDP stream on the site's relay is bound to a port the relay chooses, whatever OPEN_UDP asked (OPENED names it), and
hears a datagram only from an address and port it has itself sent to, as behind a NAT: anything else is dropped
without a word (counted, and the count logged when the stream closes), so no account can run a UDP listener on the
server's address and no stream hears another's peers. A stream remembers at most 64 such peers, the one least
recently used forgotten first, each for 180 seconds after the last datagram either way. The helper a user runs on their
own computer does neither: it binds the port asked for and hears whoever sends to it, as a program's own socket there
would.

It reports to the gate, over a Unix socket opened with a secret of their own: each connection opened (destination
host and port, the address reached), each destination refused, each connection closed (bytes each way, how long), and
every minute the bytes each account moved; the gate may log them and adds the bytes to the account's day. Through a
second Unix socket, the relay's, the gate asks how many connections each account has open, and drops an account.
Neither socket is reachable from the network.

## Proof: OSSys Helper

OSSys Helper (`tools/ossys-helper`, ADR 0199) speaks this protocol at `ws://127.0.0.1:7678/ossys-net/1`, with one
operation before HELLO, which ossys-netd does not have. OSSys sends it to OSSys Helper only.

| Op | Name | Payload | Reply |
| --- | --- | --- | --- |
| 0x0C | CHALLENGE | 32 random bytes, then the pairing's id as UTF-8 | PROOF, or ERROR `auth` if the id is not one given to this Origin |
| 0x8C | PROOF | HMAC-SHA-256, keyed by the SHA-256 of the pairing's token, of `OSSys Helper proof 1`, a zero byte and the 32 bytes | |

Both have stream number 0. CHALLENGE may come once, within the 5 seconds for HELLO, which follows it. OSSys sends no token
to a program whose PROOF is wrong. Every job of OSSys Helper's begins so (CHALLENGE, HELLO), whatever its own protocol;
ERROR before WELCOME is also how it says that the site may not use the job (`denied`), or that the job is off or the app paused (`off`, since 0.2.3; `denied` before).

Since 0.2.1 OSSys Helper may have a list of allowed addresses. Its WELCOME has `"list": true` or `false`, and as that changes it sends, with stream number 0:

| Op | Name | Payload |
| --- | --- | --- |
| 0x8D | LIST | 1 byte: 1, the list is on; 0, it is off |

What is not on the list is `denied`, a name in RESOLVE too. While the list is on OSSys uses no other relay, nor the browser, in the app's place, though the app be away.

## Error codes

| Code | Name | Becomes, in POSIX |
|---|---|---|
| 1 | refused | ECONNREFUSED |
| 2 | net-unreachable | ENETUNREACH |
| 3 | host-unreachable | EHOSTUNREACH |
| 4 | timed-out | ETIMEDOUT |
| 5 | reset | ECONNRESET |
| 6 | not-found (a name that does not resolve) | EAI_NONAME |
| 7 | denied (the relay's policy forbids it) | EACCES |
| 8 | invalid (a malformed frame or a wrong state) | EINVAL |
| 9 | auth | EACCES |
| 10 | unsupported (a feature this relay lacks) | EOPNOTSUPP |
| 11 | too-many (streams) | EMFILE |
| 12 | address-in-use | EADDRINUSE |
| 13 | failed (anything else) | EIO |
| 14 | off (OSSys Helper alone, for the whole connection: the job is turned off, or the app paused) | |

## Flow control

A TCP or WebSocket stream starts with 262144 bytes of credit each way. DATA uses up credit by the size of
its bytes; a side that has read and passed on what it received sends CREDIT to give more. A
side with no credit left stops reading from its source, so a slow reader slows the sender
down and nothing is buffered without limit. Sending beyond the credit is `invalid` and closes
the stream. Datagrams have no credit: a relay that cannot keep up drops them. ossys-netd (0.5) holds up to 1 MiB of
datagrams for OSSys on each UDP stream (each counted as its bytes and 64 more), so that a burst is kept (a TCP window
inside a WireGuard tunnel is some 185 packets; before 0.5 it held 64 datagrams); what comes beyond that, or while more
than 1 MiB is unsent on the WebSocket, is dropped and counted, and the count logged when the stream closes
(`dropped-full=`).

## Where the above is silent (added by ossys-netd; the client must agree)

- ERROR never ends a stream that is open: it answers a request (open, resolve, echo) that
  failed, or a frame for a stream number that is not open. A stream that is open ends only
  with CLOSED, which carries the reason in its code (5 reset, 8 for DATA beyond the credit or
  any other breach of the rules, 0 for CLOSE). A relay that ends a stream by itself sends CLOSED.
- A CLOSE for a stream that has already ended is ignored (its CLOSED is already on the way).
- A TCP stream stays open after both halves are finished, until CLOSE.
- RESOLVE and ECHO numbers are in the same number space as streams: OSSys must not use one
  that is open or in flight (the relay answers `invalid`), and the answer carries the same number.
  At most 16 requests may be in flight.
- A relay gives CREDIT back once the bytes have reached the operating system's socket, in
  steps of at least 32768 bytes; a datagram to a name is looked up on its own.
- A relay may refuse any destination its policy forbids with `denied` (UDP: ERROR on the
  stream for that datagram; the stream stays open).

## What a relay must not do

- Listen on anything but loopback (the helper), or accept without TLS (a remote relay).
- Accept incoming connections on a user's behalf: there is no listen operation. (A UDP stream of the helper hears any
  sender on its port; the site's relay's hears only those it has sent to, see "Tickets".)
- Act before HELLO has been accepted.
- Keep a stream's connection open after the WebSocket closes: everything belonging to it is
  closed at once.
