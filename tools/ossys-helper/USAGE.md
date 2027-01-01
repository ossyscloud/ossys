# The job Usage: its protocol, version 1

How OSSys Helper tells OSSys how busy this computer is (ADR 0204). It is figures alone: no program's name, no process, no file, and nothing a page can change.

The connection is a WebSocket to `ws://127.0.0.1:7678/ossys-usage/1`, begun as every job's is (`../ossys-netd/PROTOCOL.md`, "Proof: OSSys Helper"): CHALLENGE, PROOF, HELLO
with the token of a pairing that has a yes for `usage`, then WELCOME. Frames are the relay's: an operation (1 byte), a number (4 bytes, always 0 here), a payload, which is JSON.

| From the page | | From the app | |
| --- | --- | --- | --- |
| `0x10` ASK | `{"cards":true}`: send samples, with the graphics cards or (`false`) without. Sent again to change that | `0x81` WELCOME | `{"version":1,"name":"OSSys Helper 0.2.3"}` |
| | | `0x90` SAMPLE | once a second from the first ASK until the connection closes |
| | | `0x8f` ERROR | the connection is over: a code (2 bytes, little-endian), then why. 7: this site has no yes for Usage. 14: Usage is off, or the app is paused |

**SAMPLE**: `{"cpu","threads","memory","used","cards":[{"name","busy","memory","used"}]}`. `cpu` and a card's `busy` are in a hundred, `cpu` of all the threads together over the
last second; memory is in bytes. `cards` is empty where none was asked for, or none can be measured: only NVIDIA's, on Windows, for now.

Nothing is measured while no page is connected. The cards are asked only while a page wants them, as asking all the time can keep a laptop's card awake.
