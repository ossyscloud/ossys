# OSSys Helper

An app for the user's own computer that does jobs for OSSys, which runs in a browser. The design is
`docs/adr/0199-ossys-helper-an-app-on-the-users-computer.md`; what users read is `packages/apps/Docs/Helper.html`.
It has three jobs: **Network**, this computer as OSSys's networking relay, speaking `../ossys-netd/PROTOCOL.md`; **Models**, language
models run here by Ollama for Angus and `ask`, speaking `MODELS.md` (`docs/adr/0201-models-on-the-users-computer.md`);
and **Usage**, how busy this computer is, for the icon bar, speaking `USAGE.md` (`docs/adr/0204-how-busy-the-computer-is.md`).

## Build

    tools/ossys-helper/build.sh

in the dev container. It vets the program for both systems and puts `OSSysHelper.exe` (Windows 11, x86-64) and
`ossys-helper` (Linux) in `.cache/helper/`. The first run fetches Go, pinned in `toolchains/go/install.sh`, into `.cache`, and the two
libraries `go.sum` pins. No C compiler is used. `go.sh` runs that Go for anything else (`go.sh fmt ./...`).

`OSSysHelper.exe` runs from wherever it is put. Users get it from the releases of this repository tagged `helper-v<version>`, where Configure ▸ OSSys Helper leads. There is no installer yet, it is not signed, and it has no picture in Explorer.

## Where things are

- `main.go` puts the parts together.
- `internal/helper`: the app. Settings, pairing, the port, what the window shows and may ask (`window.go`, `window.html`),
  and the two interfaces: `Job` and `System`.
- `internal/network`: the job Network. `policy.go` is what it always refuses, `list.go` the user's list of allowed addresses.
- `internal/models`: the job Models. `pins.go` and `pinned/` say which Ollama and which models, to the byte: to change one, take the release's
  SHA-256, or the manifest from `registry.ollama.ai/v2/library/<name>/manifests/<tag>`, whole, and its hash. `fetch.go`, `unpack.go`,
  `engine.go` (Ollama as a child process; `child_*.go` is how it ends with the app) and `session.go` (the protocol).
- `internal/usage`: the job Usage. The measuring itself is `internal/system/usage*.go`, which the Models tab shows too.
- `internal/system`: what is particular to Windows (window, icon, start at sign-in) and to Linux.
- `internal/ws`: WebSocket framing, a server's half.

A new job is a type with `helper.Job`'s methods, added in `main.go`. The app hands it connections whose site, token and
leave it has checked. No job runs programs for OSSys, and nothing here is made for it: Models starts Ollama, and nothing else.

## On Linux

There is no window yet. The program runs in a terminal: it prints a site's question and takes `yes` or `no`, `quit`, or a line of
what the window would send, such as `{"do":"state"}`, `{"do":"press","job":"models","name":"get","id":"ollama"}` (or `delete`, `stop`; or a model's name) or `{"do":"tick","job":"network","name":"computer","on":true}`, `{"do":"only","job":"network","on":true}`, `{"do":"list-add","job":"network","id":"*.example.org"}` (or `list-remove`).

## Settings

`%APPDATA%\OSSys Helper\settings.json` on Windows, `~/.config/ossys-helper/settings.json` on Linux: the jobs' switches, ticks and list of allowed addresses, and the paired
sites with a hash of each one's token. WebView2 keeps its own files in `%LOCALAPPDATA%\OSSys Helper`. "Start when I sign in" is a value in the
user's own `Run` key in the registry. Ollama and the models are in `%LOCALAPPDATA%\OSSys Helper\Models` (`~/.local/share/ossys-helper` on Linux). Nothing else is written, and deleting these removes all of it.

Options: `--background` (no window at the start), `--port`, `--folder`, `--max-connections` (for tests: OSSys looks for port 7678).

## Tests

    tools/ossys-helper/go.sh test ./...
    cd tools/ossys-netd && OSSYS_RELAY=$PWD/../../.cache/helper/ossys-helper python3 -m unittest test_netd

The second is ossys-netd's own tests of the protocol, run against this program. Those that do not apply are skipped, each
saying why. With the Net module, it is tried in `packages/modules/test/net.test.ts` and `tests/e2e/net.spec.ts`.

The Windows parts (`*_windows.go`) are only compiled and vetted here: there is no Windows to run them on.
