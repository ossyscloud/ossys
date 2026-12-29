# OSSys

OSSys is an operating system that runs in a web browser. A small kernel written in TypeScript runs in a worker,
programs compiled to WebAssembly run on a POSIX layer beneath it, and the screen is a desktop in the style of
RISC OS. Python is the built-in language; bash, the GNU tools, C programs and Node programs run as well.

## Licence

BSD-3-Clause: see [LICENSE](LICENSE). This repository holds only code under that licence or compatible
permissive ones. The parts of OSSys under other licences (the GNU userland, WebDog, the GTK stack and its
applications, the games and others) are components, each in a repository of its own under its own licence;
[NOTICE](NOTICE) says more.

## Setting up

On Debian or Ubuntu, or in a plain container of either:

```sh
scripts/setup-dev.sh --print     # what it would do, and which steps need root
scripts/setup-dev.sh             # the system's packages (through sudo), Node, pnpm, wasi-sdk, Binaryen,
                                 # Playwright's Chromium and Firefox; then it says which file to source
. ~/.local/share/ossys-tools/env.sh
```

The toolchains are pinned by the install scripts in `toolchains/`, Node in `scripts/setup-dev.sh`, and pnpm and
the browsers by `package.json`.

## Commands

```sh
pnpm install             # the dependencies
pnpm components fetch    # the components, at the commits components.json pins
pnpm image               # on an empty cache, the whole build with no step by hand: the C library, the ports in
                         # their order (the compilers that run inside OSSys, clang, lld, MLIR and flang, among them),
                         # the programs, and the packed system image
pnpm dev                 # the development server, on http://localhost:5173
pnpm check               # the checks: lint, types, the tests in Node and in the browsers, for what changed
```

The first `pnpm image` takes many hours (the compilers alone about 2.5 hours at four jobs and 6 GB) and needs a great
deal of disk; later runs build only what changed. Settings, in the environment or in `.env`:

- `OSSYS_LLVM=0` leaves the compilers out (an image with no compiler: its tests skip). A build already in the cache is
  still packed. The build is stamped, so it is made once.
- `OSSYS_LLDB=0` leaves out the debugger lldb, which is otherwise built after the compilers (about 10 minutes), and is
  left out with them.
- `OSSYS_LIBREOFFICE=1` builds LibreOffice (about three hours and 9 GB); without it the recipe is left out until built.
- `OSSYS_RISCOS_MODULES=1` puts RISC OS 5's system files in the image; the recipe fetches them (RISC OS Open's
  Apache-2.0 ROM and the SharedUnixLibrary module, each checked against its pinned SHA-256) on its first run.

`toolchains/ports/llvm/NOTES.md` has the compilers' details.

To serve OSSys from your own machine or server (the headers it needs, the sandbox for Node programs, storage,
the network relay, running with or without a sign-in gate, and the source you must offer with what you serve):
[DEPLOY.md](DEPLOY.md).

Also: `pnpm lint`, `pnpm typecheck`, `pnpm test` (Vitest, in Node), `pnpm test:e2e` (Playwright),
`pnpm build` (the production page), `pnpm check:full` (everything, in both browsers). To run the check before
each commit: `git config core.hooksPath .githooks`.

## Releases

What each release brings is in [CHANGELOG.md](CHANGELOG.md), in plain words for users: a change a user would notice
adds its line under `## Unreleased`. The build makes the page's "What's new" from it (`changelog.html`, without
Unreleased), which the OSSys menu opens. For a release, after the version in `packages/image/root/sys/version` is
bumped:

```sh
pnpm release-notes --check                  # Unreleased says something, and the version has no notes yet
pnpm release-notes --cut 1.4.0 2027-01-05   # Unreleased's notes become 1.4's (a patch is folded into its minor)
git tag v1.4.0                              # from 1.4 on, each release is tagged on its version's commit
```

## Components

`components.json` names each component: its repository, the commit it is pinned at, its licence, whether the
base needs it, and the components it builds on. `pnpm components fetch` puts them in `.cache/components/`, and
`pnpm components status` says what is there. `ossys-gnu` is required to build an image; an optional component
that is absent is left out, with its applications. `OSSYS_COMPONENT_<NAME>=<dir>` builds from a local checkout
of one in place of its pin. Not every component is there for its licence: `ossys-riscos`, the RISC OS personality,
is BSD-3-Clause like the base, and is a component to show that a personality is pluggable. A personality is a
program and its manifest in `/usr/lib/personalities`, both put in the image by the component's recipe.
`ossys-linux` is BSD-3-Clause too: its recipe fetches Debian's libraries, under their own licences, from a dated
snapshot of Debian's archive into the image's `/usr/systems/linux`, where x86-64 programs run by Blink find them.
