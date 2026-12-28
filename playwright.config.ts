import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { componentTests } from "./packages/image/src/components.ts";

// Most tests run against the dev server. The offline tests need the production build (only
// that has a service worker), served by `vite preview` on another port; `pnpm check` builds
// it just before.
// Two sizes of run (see scripts/check.sh). The everyday one (`pnpm check`, the gate before a
// commit) is the system's tests in Chromium, Firefox on the specs that try the platform
// itself, and nothing that needs the internet; applications' own specs are left out unless
// the application changed (OSSYS_SKIP_SPECS names those to leave out). The full one
// (`pnpm check:full`, OSSYS_FULL=1) is everything in both browsers.
// The components' specs (components/<name>/tests) are projects of their own, "chromium:<name>" (and, in the
// full run, "firefox:<name>"): every component's, or those OSSYS_COMPONENT_TESTS names (`pnpm check` names those whose
// files changed; `pnpm components check <name>` runs one's).
const FULL = !!process.env.OSSYS_FULL;
/** Specs to leave out of this run: applications that have not changed. */
const SKIPPED = process.env.OSSYS_SKIP_SPECS ? [new RegExp(`/(${process.env.OSSYS_SKIP_SPECS})\\.spec\\.ts$`)] : [];
// The audio spec is run by itself (scripts/check.sh, OSSYS_AUDIO_ALONE): beside the others the machine is too busy to
// keep /dev/dsp's 150 ms of sound fed, and its check of no underruns fails for that alone.
const AUDIO_APART = process.env.OSSYS_AUDIO_ALONE ? [/audio\.spec\.ts/] : [];
/** What Firefox runs every time: the boot, the consoles and shells, the window manager's look, the terminal and the sandbox. */
const FIREFOX_ALWAYS = /(boot|console|bash|look|terminal|filer-modern|modern|tabs|audio|applets|sandbox)\.spec\.ts/;
const DEV = "http://localhost:5173";
const PREVIEW = "http://localhost:4173";
const COMPONENTS = componentTests(fileURLToPath(new URL(".", import.meta.url)));
// Chromium is the browser itself in its headless mode (`channel: "chromium"`), not Playwright's default for headless
// runs, chrome-headless-shell: in the shell a program's read or write outside its memory ends the page (the renderer,
// by signal 11) where the browser raises WebAssembly's trap and only the program ends, as it does for people
// (docs/ref/posix.md, "What a trap looks like from outside").
const CHROME = { ...devices["Desktop Chrome"], channel: "chromium" };

export default defineConfig({
  testDir: "tests/e2e",
  // (Tests that go out to the internet say so in their names. They fail for reasons that are not ours.)
  ...(FULL ? {} : { grepInvert: /\[internet\]/ }),
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Four browsers at once in the check: at six (half the dev machine's twelve), with the dev server and
  // the programs inside each page, tests that pass alone in seconds ran past their timeouts.
  ...(process.env.CI ? { workers: 4 } : {}),
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  // (Every browser is one that has seen the Welcome window, which the first start of a new one shows: the Welcome's own
  // test starts without it. See !Welcome, and desktop.ts. And one that last ran as the dev server's user, `user:1000`, as
  // its `ossys-who` cookie says: otherwise the first start would forget, as a browser with no note is, what a test set
  // before it, account.ts.)
  use: { baseURL: DEV, storageState: { cookies: [], origins: [DEV, PREVIEW].map((origin) => ({ origin, localStorage: [{ name: "ossys-welcome", value: "seen" }, { name: "ossys-account", value: "user:1000" }] })) } },
  webServer: [
    {
      command: "pnpm dev",
      url: DEV,
      reuseExistingServer: true, // so the check also works while `pnpm dev` is running
    },
    {
      command: "pnpm --filter @ossys/desktop exec vite preview --port 4173 --strictPort",
      url: PREVIEW,
      reuseExistingServer: true,
    },
  ],
  projects: [
    { name: "chromium", testIgnore: [/offline\.spec\.ts/, ...SKIPPED, ...AUDIO_APART], use: CHROME },
    { name: "firefox", ...(FULL ? { testIgnore: [/offline\.spec\.ts/, ...AUDIO_APART] } : { testMatch: FIREFOX_ALWAYS, testIgnore: AUDIO_APART }), use: { ...devices["Desktop Firefox"] } },
    { name: "offline-chromium", testMatch: /offline\.spec\.ts/, use: { ...CHROME, baseURL: PREVIEW } },
    { name: "offline-firefox", testMatch: /offline\.spec\.ts/, use: { ...devices["Desktop Firefox"], baseURL: PREVIEW } },
    // (Only the specs: the Vitest files beside them are Vitest's.)
    ...COMPONENTS.map((c) => ({ name: `chromium:${c.name}`, testDir: c.dir, testMatch: /\.spec\.ts$/, use: CHROME })),
    ...(FULL ? COMPONENTS.map((c) => ({ name: `firefox:${c.name}`, testDir: c.dir, testMatch: /\.spec\.ts$/, use: { ...devices["Desktop Firefox"] } })) : []),
  ],
});
