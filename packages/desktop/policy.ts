// The Content-Security-Policies OSSys's documents are served with (ADR 0095, ADR 0112): the one source of their text.
// The page's build and dev server read it (packages/desktop/vite.config.ts), the sandbox's (packages/sandbox/vite.config.ts),
// and a deployment's checks (a site's server must send the same: docs/ref/gate-interface.md says what, where). Pure: no
// imports, so that each of those can load it.

/**
 * The page's: `/`, its scripts and its workers' (a worker has the policy its own script came with), `sw.js`, the image's
 * files and `oauth/callback.html`. Each allowance and why:
 * - `script-src 'self' 'wasm-unsafe-eval'`: the page's own built scripts alone, none written into a page, no `eval`;
 *   WebAssembly compiled from bytes (every program, in Chromium and Firefox alike).
 * - `worker-src 'self'`: the kernel's, the modules' and the processes' workers, and the service worker, from the page's
 *   own files.
 * - `style-src 'self'`: the page's style sheets, and nothing inline: no `<style>` element and no `style` attribute from
 *   markup. (Style set from the page's own script, the CSSOM and constructed style sheets, is not the policy's to stop.)
 * - `img-src 'self' data: blob:`: sprites, themes' pictures and thumbnails are `blob:` URLs the page makes; small
 *   pictures in its style sheet and Browse's pictures are `data:`.
 * - `connect-src 'self' blob: https: wss:` and WebSockets to this machine: the image and the gate's API are the page's own;
 *   storage providers, an S3-compatible endpoint the user names, and programs' connections through the browser (HTTP and
 *   WebSockets to any site) cannot be listed; the relay helper runs on the user's own machine (`ws://localhost`).
 *   `blob:`: the page's own `blob:` URLs may be read back (the tests read a printed or saved file, or a sprite, so); they
 *   reach nothing outside.
 * - `frame-src blob: https:`: the sandbox's frame, Browse's framed sites (any secure site) and a PDF to print (`blob:`).
 * - `manifest-src 'self'`: what a phone needs to put OSSys on its home screen (`/manifest.webmanifest`, ADR 0173).
 * - `form-action 'self'`: Log out is a form, to the gate.
 * - `report-uri`: what a browser refuses under the policy it also tells the site, a POST to `REPORT_PATH` (ADR 0141).
 */
const PAGE: readonly (readonly [string, ...string[]])[] = [
  ["default-src", "'none'"],
  ["script-src", "'self'", "'wasm-unsafe-eval'"],
  ["worker-src", "'self'"],
  ["style-src", "'self'"],
  ["img-src", "'self'", "data:", "blob:"],
  ["connect-src", "'self'", "blob:", "https:", "wss:", "ws://localhost:*", "ws://127.0.0.1:*"],
  ["frame-src", "blob:", "https:"],
  ["manifest-src", "'self'"],
  ["object-src", "'none'"],
  ["form-action", "'self'"],
  ["base-uri", "'none'"],
  ["frame-ancestors", "'none'"],
];

/**
 * Where a browser sends its report of what the policy refused (ADR 0141): a path of the gate's (docs/ref/gate-interface.md
 * says what a gate does with it), which the dev server and `vite preview` answer themselves. `report-uri` alone, with no
 * `report-to`: Chromium and Firefox both honour it from the response's header and post at once, in one form
 * (`application/csp-report`); where `report-to` is given too, each leaves `report-uri` and sends by the Reporting API
 * instead, later, in batches and in another form.
 */
export const REPORT_PATH = "/gate/csp-report";

/**
 * Trusted Types (ADR 0142): the page's script may hand a string to nothing that parses it as markup or loads it as
 * script (`innerHTML`, `srcdoc`, `DOMParser`, a worker's address, ...) unless one of these policies made it, each for
 * one need, each in a file of its own under `src/trusted/` which says why. The page builds what it shows by DOM calls.
 */
export const TRUSTED_TYPES: readonly string[] = ["ossys-worker", "ossys-parse", "ossys-frame"];
const TRUSTED: readonly (readonly [string, ...string[]])[] = [
  ["require-trusted-types-for", "'script'"],
  ["trusted-types", ...TRUSTED_TYPES],
];
const text = (directives: readonly (readonly string[])[]): string => directives.map((d) => d.join(" ")).join("; ");

/**
 * The page's policy. `local`: a developer's machine, where the sandbox and the tests' sites are served over plain http
 * (`http:` added to connections and frames; from an https page a browser refuses those anyway). `trustedTypes`: with
 * Trusted Types required as well, enforced: not sent by a site until its owner says (until then `trustedTypesPolicy`,
 * only reported).
 */
export function pagePolicy(local = false, trustedTypes = false): string {
  const page = PAGE.map(([name, ...values]) => [name, ...values, ...(local && (name === "connect-src" || name === "frame-src") ? ["http:"] : [])]);
  return text([...page, ...(trustedTypes ? TRUSTED : []), ["report-uri", REPORT_PATH]]);
}

/**
 * Trusted Types alone, as a `Content-Security-Policy-Report-Only` beside the page's policy: nothing is refused, and what
 * would be is reported to `REPORT_PATH`. The dev server and `vite preview` send it, so the tests fail on a string that
 * reaches a sink; a site sends it, or the enforcing form, when its owner says.
 */
export function trustedTypesPolicy(): string {
  return text([...TRUSTED, ["report-uri", REPORT_PATH]]);
}

/**
 * The sandbox's, on its own origin (ADR 0075): its own code alone, which compiles what it is given (a Node program is
 * code the runtime compiles: `'unsafe-eval'`, and `blob:` for the ES modules it makes), connects nowhere (its processes
 * reach the system only through their call buffers), and is framed by the page's origins alone.
 */
export function sandboxPolicy(parents: readonly string[]): string {
  return `default-src 'none'; script-src 'self' blob: 'unsafe-eval'; worker-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${parents.join(" ")}`;
}

/** The sandbox's service worker's: it fetches its own version's files, and nothing else. */
export const SANDBOX_WORKER_POLICY = "default-src 'none'; connect-src 'self'";

/**
 * What's new (`changelog.html`) and the Source code page (`source.html`), as a server sends it: they run no script and
 * load nothing but the site's icon (a browser asks for `/favicon.ico`), and their style is inline. Each carries a narrower one in itself (`pagesPolicy`, its own style's hash),
 * which a browser enforces as well; the server's adds what a page cannot say of itself, `frame-ancestors`.
 */
export const PAGES_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** What such a page carries in itself: its one inline style sheet, by its SHA-256 (`hash`, base64), the site's icon, and nothing else. */
export const pagesPolicy = (hash: string): string => `default-src 'none'; style-src 'sha256-${hash}'; img-src 'self'; base-uri 'none'; form-action 'none'`;

/** The short page the service worker makes when What's new or the Source code page is asked for offline with no copy kept. */
export const OFFLINE_PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
