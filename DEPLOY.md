# Building and serving OSSys yourself

How to go from a clone of this repository to OSSys served from your own machine or server. Everything here is
what the code in this repository and its components does; nothing needs any other repository.

## 1. The build environment

On Debian or Ubuntu (or a plain container of either), as in [README.md](README.md):

```sh
scripts/setup-dev.sh --print     # what it would do, and which steps need root
scripts/setup-dev.sh             # the system's packages (through sudo), Node, pnpm, wasi-sdk, Binaryen, Playwright's browsers
. ~/.local/share/ossys-tools/env.sh
pnpm install
```

The toolchains are pinned by `toolchains/*/install.sh`, Node by `scripts/setup-dev.sh`, pnpm and the browsers by
`package.json`. Building needs the network: each port's recipe downloads its upstream release and checks it by SHA-256.

## 2. The components

```sh
pnpm components fetch            # each component, at the commit components.json pins, into .cache/components/
pnpm components status
```

`ossys-gnu` is required; leave out any optional one and its applications are left out of the image. To build from a
checkout of your own: `OSSYS_COMPONENT_<NAME>=<dir>` (the name in capitals, `-` as `_`).

## 3. Settings

Copy `.env.example` to `.env` (never commit it) and set what you need; everything is optional:

- `OSSYS_SITE_ORIGIN` and `OSSYS_SANDBOX_ORIGIN`: the origin your page is served from and the origin of the sandbox
  where Node programs run (step 6). Without both, the build runs but Node programs do not.
- `VITE_OSSYS_DROPBOX_APP_KEY`, `VITE_OSSYS_GDRIVE_*`, `VITE_OSSYS_ONEDRIVE_*`: the applications through which users
  keep `/home` in Dropbox, Google Drive or OneDrive (step 8). Without them `/home` is kept in the browser's memory,
  or in a folder of the user's computer (Chromium only).
- A component's own settings, which its README names (`ossys-riscos`: `OSSYS_RISCOS_MODULES`, `OSSYS_RISCOS_ADDON_URL`).

## 4. The image and the page

```sh
pnpm image      # the C library, the ports, the programs, and the system image in .cache/img/ (hours the first time)
pnpm build      # the sandbox, then the page, into packages/desktop/dist/
pnpm preview    # optional: serves dist/ on http://localhost:5173 with the headers below, to try it
```

`pnpm build` carries the image with it: `packages/desktop/dist/` is the whole site, with the image in `img/`
(`manifest.json` and `blobs/`) and the sandbox's files in `sandbox/<version>/`. Build the image first. The compilers
that run inside OSSys are a separate, longer build: `toolchains/ports/llvm/NOTES.md`.

## 5. Serving the page

Serve `packages/desktop/dist/` as static files, over HTTPS (a browser allows a service worker and cross-origin
isolation only on HTTPS or `localhost`). Every response, error pages included, needs:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Origin-Agent-Cluster: ?1
```

Without them the page has no `SharedArrayBuffer` and refuses to start. (`dist/_headers` lists them for hosts that
read such a file.) Also recommended, as the dev server and `pnpm preview` enforce it (`packages/desktop/policy.ts`, its one
source; `docs/ref/gate-interface.md`; `changelog.html` and `source.html` get `default-src 'none'; style-src
'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` in its place):

```
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob: https: wss: ws://localhost:* ws://127.0.0.1:*; frame-src blob: https:; manifest-src 'self'; object-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; report-uri /gate/csp-report
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

`report-uri` has a browser tell the site what the policy refused: a POST of a small JSON report to `/gate/csp-report`,
which a sign-in gate in front of the site answers 204 (limited in size and rate, keeping the directive and the blocked
origin, nothing of who sent it). A host with nothing at that path answers 404 and nothing follows; the directive may
also be left off there.

Caching: `img/blobs/*` are named by their content's hash and never change (`Cache-Control: public, max-age=31536000,
immutable`); `img/manifest.json`, `sw.js`, `index.html` and `changelog.html` (What's new, the release notes) must be revalidated (`no-cache`). A blob named `<hash>.gzip`
is gzip data the page unpacks itself: serve it as `application/octet-stream`, with or without `Content-Encoding`.
Serve `.js` files as JavaScript (the workers are modules). `oauth/callback.html` must be reachable by anyone: the
storage providers' sign-in pages send the browser back there.

## 6. The sandbox for Node programs

Node programs run in a hidden frame on another origin, never the page's. Serve the contents of
`packages/desktop/dist/sandbox/` (one directory per sandbox version) as the root of `OSSYS_SANDBOX_ORIGIN`, so that
`<sandbox origin>/<version>/` is that version's `index.html`, with these headers on every response:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: cross-origin
Content-Security-Policy: default-src 'none'; script-src 'self' blob: 'unsafe-eval'; worker-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <your page's origin>
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Origin-Agent-Cluster: ?1
```

(`sandboxHeaders` in `packages/sandbox/vite.config.ts`.) Give the sandbox a registrable domain of its own. A name under
the page's (a subdomain) is accepted, but it is the same site to a browser, so its requests carry the site's cookies:
if a sign-in gate is in front, it must then refuse every request with `Sec-Fetch-Site: same-site` that is not a
top-level navigation. The build refuses the page's own name, or a name the page's is under.

## 7. With no sign-in gate

OSSys needs no gate: on a static host the gate's paths (`/login`, `/gate/api/...`) answer 404, which the page takes
as "no gate here". Then:

- whoever opens the page is the user `user` (uid 1000) in the group `allusers` (gid 100); `/home` is in memory until
  the user connects storage (Configure ▸ Storage);
- there is no sign-in, account, session renewal, site relay or key for suspended sessions' exact parts;
- a directory the image keeps for a group (`/usr/systems/linux` for `linux`, from `ossys-linux`; `/usr/systems/riscos`
  for `riscos`, from `ossys-riscos` with `OSSYS_RISCOS_MODULES=1`) is not shown to that user, who is in no such group.
  The page reads the groups from a readable cookie, `ossys-who` over http and `__Host-ossys-who` over https, whose value
  is `<name>:<uid>:<gid>:<group>.<gid>+<group>.<gid>...` (`whoIsUsing` in `packages/desktop/src/boot.ts`; the groups'
  gids are those of the image's access map, `groupsWithoutGate` in `packages/abi/src/owners.ts`), so a server may set
  it, as the dev server does. A static server refuses no one: every blob, a group's among them, is fetchable by anyone
  who reads `manifest.json`. Build without a component whose files you may not give to everyone.

## 8. Storage providers (optional)

Each is an application you register with the provider; OSSys signs in from the browser with PKCE, and every
provider sends the browser back to `https://<your site>/oauth/callback.html` (and, for development,
`http://localhost:5173/oauth/callback.html`): register both as redirect addresses.

- Dropbox: an app with "Allow public clients (Implicit Grant & PKCE)"; its app key is `VITE_OSSYS_DROPBOX_APP_KEY`.
- Google Drive: a Web application client with the scope `https://www.googleapis.com/auth/drive.file` (or `drive`,
  with `VITE_OSSYS_GDRIVE_SCOPE=drive`); Google gives a web client's tokens only with its secret, so set either
  `VITE_OSSYS_GDRIVE_CLIENT_SECRET` (then visible in the page) or `VITE_OSSYS_GDRIVE_TOKEN_URL`, a token exchange of
  your own that adds it.
- OneDrive: a Microsoft Entra registration with a single-page application platform, delegated Microsoft Graph
  permissions `Files.ReadWrite` and `offline_access`; `VITE_OSSYS_ONEDRIVE_CLIENT_ID`, and `VITE_OSSYS_ONEDRIVE_TENANT`
  (`common` by default).

## 9. The network relay

A page cannot open TCP or UDP sockets. `tools/ossys-netd` (one Python file, the standard library only) is the relay:

- on each user's own computer: `python3 tools/ossys-netd/ossys-netd.py --origin https://<your site>`, then the token it
  prints in Configure ▸ Network ([tools/ossys-netd/README.md](tools/ossys-netd/README.md));
- or as your site's relay for everyone, behind TLS, with `--tickets`, which needs a gate that issues tickets
  ([tools/ossys-netd/PROTOCOL.md](tools/ossys-netd/PROTOCOL.md), "Tickets"). A relay others use connects out from
  your server's address: decide who may use it and which ports.

## 10. A sign-in gate (optional)

No gate is part of OSSys. A gate is a service in front of the site's files; what the page asks of one:

- **Its paths**, which the page's service worker never keeps: exactly `/login`, `/recover`, `/logout`, `/inactive`,
  `/account`, `/admin`, `/check`, and everything under `/enrol/`, `/email/`, `/recover/`, `/account/`, `/admin/`,
  `/gate/` (`GATE` in `packages/desktop/vite.config.ts`). `/oauth/` is served with or without a session.
- **The site's files** with no good session: a navigation may be redirected to `/login`, anything else gets 401
  (the page then offers "Sign in again"). A blob of a group's directory asked for by someone outside the group gets
  403: `pnpm image` writes `.cache/img-access.json`, the blobs' hashes and the groups each is for.
- **The cookie**: the gate sets the readable cookie described in step 7, naming the user, a uid and gid of its own for
  each account (never reused), and the groups, `allusers.100` among them.
- **Its API**, under `/gate/api/`, same-origin, none of it required: `GET account` (the account's summary for
  Configure ▸ Account; 403 with `{"state": "disabled"|"removed"|"expired"}` makes the page delete what the browser
  kept and go to `/inactive`), `POST session/renew` (daily), `GET storage` (`{"provider": "<word>"}`, where the
  account's `/home` is kept), `GET relay-ticket` (`{"ticket", "url", "expires"}` for the site's relay), `POST
  oauth/gdrive` (Google's token exchange with the account's own client secret added), `POST session-key` (a fixed 32
  byte key per account, base64url, for suspended sessions; 404 if the gate keeps none). Each answers 401 when not
  signed in, and 404 means "not here". The callers are `packages/desktop/src/account.ts`, `boot.ts`, `base.ts`,
  `sessions.ts` and `packages/modules/src/net.ts`.
- **Logging out** is a form the page posts to `/logout`.

## 11. The source of what you serve

Serving the image to browsers is distributing it: the programs in it under the GNU GPL, LGPL and AGPL oblige you to
offer their corresponding source to those you serve. It is this repository and the components at the commits
`components.json` pins (each copyleft component's README, "Corresponding source", says what that means and how to
offer it), the upstream releases their recipes name, and for `ossys-linux` Debian's source packages, which the image's
`/usr/systems/linux/usr/share/doc/PACKAGES` names. The image lists every part's licence in `/usr/share/doc/LICENCES`,
and the page's build writes the licences of its own dependencies into `THIRD-PARTY-NOTICES.txt` beside it. FFmpeg,
built by this repository's own recipe, is under the LGPL, version 2.1 or later: its release and the recipe are its
source.
