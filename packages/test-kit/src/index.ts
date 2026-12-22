// @ossys/test-kit: the base's test helpers that the components' tests use, so that a component's tests,
// in its own repository, are run from a base checkout and import nothing of the base's by a relative path.
//
//   @ossys/test-kit             the whole stack in Node (bootStack), the image as built as one user sees it (imageAs),
//                               the conformance harness, the stand-ins for the page's audio and for the relay, the
//                               network tests' helpers, Python's files, pixel surfaces, a personality's manifest read as
//                               the system reads it, and where the base's build outputs are
//   @ossys/test-kit/e2e         Playwright: booting the desktop, a Terminal window and a command in it, the Filer's viewers
//   @ossys/test-kit/checkpoint  Vitest: a program frozen in one whole stack and thawed in another
//
// The package has no dependencies of its own: what it gives from other packages it takes by relative paths into them,
// where their own imports are resolved, so it needs no node_modules of its own. Its helpers stay where the base's tests
// have always had them (packages/personalities/test, packages/modules/test, ...); these are the names others use.
import { readFile } from "node:fs/promises";
import type { Client, FsDescriptor, FsFileswitch } from "../../abi/src/index.ts";
import { root } from "../../personalities/conformance/harness.ts";
import type { Stack } from "../../personalities/test/stack.ts";

export { bootStack, type Stack, type StackLayout, type StackNetwork } from "../../personalities/test/stack.ts";
export { boot, install, root, runProgram, type Result, type Status } from "../../personalities/conformance/harness.ts";
export { NodeRelay } from "../../modules/src/node/relay.ts";
export { FakeAudio, type FakeStream } from "../../modules/test/fake-audio.ts";
export { ETC, helper, loopbackServers, nodeNet, startHelper } from "../../personalities/test/net-helpers.ts";
export { pythonBuilt, pythonFiles, pythonLib, pythonOut } from "../../personalities/test/python-port.ts";
export { SURFACE, SURFACE_STATE, surfaceOf } from "../../abi/src/pixel-surface.ts";
export { FsOpenFlags, type FsDescriptor } from "../../abi/src/index.ts";
export { matches, parseManifest, refusal, type Manifest } from "../../modules/src/personalities.ts";
export type { DisplayCommand, DisplayEvent, RawInputKind } from "../../kernel/src/index.ts";

/** What the ports put in the image (`pnpm ports`): .cache/ports/out of the base's checkout. */
export const out = new URL(".cache/ports/out/", root);
/** The programs `pnpm programs` built (.cache/programs), e.g. `posix/freezetest.wasm`, `system/lpr.wasm`. */
export const programs = new URL(".cache/programs/", root);
/** The image's own tree in the base (packages/image/root), e.g. its /etc. */
export const imageRoot = new URL("packages/image/root/", root);
/** The image as built (`pnpm image`): .cache/img of the base's checkout, its manifest.json and blobs/. */
export const img = new URL(".cache/img/", root);

/**
 * The image built in `dir` as one user sees it: FileSwitch over HTTPFS, as the page has them, for ann (1001) in `groups`
 * ("<name>.<gid>+...", or "" for none), the image's files served from the directory. Its root, to list and read.
 */
export async function imageAs(dir: URL, groups: string): Promise<FsDescriptor> {
  const [{ Kernel }, { createTestHost }, { default: fileswitch }, { default: httpfs }] = await Promise.all([
    import("../../kernel/src/index.ts"), import("../../kernel/src/testing.ts"), import("../../modules/src/fileswitch.ts"), import("../../modules/src/httpfs.ts")]);
  // (HTTPFS fetches by the page's fetch: the image's address is answered from the directory, anything else as before.)
  const base = `http://image-${served.size}.test/img/`;
  served.set(base, dir);
  if (!wrapped) {
    const real = globalThis.fetch;
    wrapped = true;
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      for (const [at, from] of served) {
        if (!url.startsWith(at)) continue;
        try { return new Response(await readFile(new URL(new URL(url).pathname.slice(new URL(at).pathname.length), from))); } catch { return new Response("", { status: 404 }); }
      }
      return real(input, init);
    };
  }
  const kernel = new Kernel(createTestHost());
  const words = groups ? ` groups=${groups}` : "";
  await kernel.install(fileswitch, null, `/=httpfs,ro user=ann:1001:1001${words}`);
  const loaded = await kernel.install(httpfs, null, `${base}${words}`);
  if (!loaded.ok) throw new Error(`the image in ${dir.pathname} could not be read: ${loaded.error}`);
  let client!: Client;
  await kernel.install({
    manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  const r = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
  if (!r.ok) throw new Error("no root");
  return r.value;
}
const served = new Map<string, URL>();
let wrapped = false;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Ends a stack for good: every process killed (which ends its worker), then every module but the kernel, last loaded
 * first (which stops the workers of those that have one, and lets go of what each held: MemFS's volumes, with
 * every file installed in them). Waits at most `ms` for the processes to end, and a second for each module.
 */
export async function shutDown(s: Stack, ms = 2000): Promise<void> {
  const running = () => s.kernel.processes().filter((p) => p.running);
  for (const p of running()) s.kernel.signal(p.pid, 9);
  for (const until = Date.now() + ms; running().length && Date.now() < until;) await pause(10);
  for (const m of s.kernel.enumerate().reverse()) if (m.title !== "Kernel") await Promise.race([s.kernel.kill(m.title).catch(() => {}), pause(1000)]);
}

/** What still runs in a stack beyond `kept` (pids), each as "pid name", for a test's error. */
export function leftRunning(s: Stack, kept: ReadonlySet<number> = new Set()): string {
  return s.kernel.processes().filter((p) => p.running && !kept.has(p.pid)).map((p) => `${p.pid} ${p.name}`).join(", ") || "nothing";
}

/**
 * A stack the tests of a file share, left clean after each test so that one that fails partway does not leave
 * what it started holding the console, where it would eat every later test's typed line. `boot` makes one (with
 * whatever modules the tests expect); `tidy`, run from afterEach (where a failed test, and each attempt of a retried one,
 * still runs it), ends every process started since the stack was booted and waits for the Supervisor's prompt. A test
 * that failed, or a stack that does not come back to its prompt in `ms`, is replaced by a fresh one (the old shut down):
 * a retry starts from a clean stack. A test that boots a stack of its own to share from then on gives it to `replace`.
 */
export class SharedStack {
  #stack: Stack | null = null;
  #kept = new Set<number>();
  readonly #boot: () => Promise<Stack>;
  readonly #ms: number;
  constructor(boot: () => Promise<Stack>, ms = 5000) {
    this.#boot = boot;
    this.#ms = ms;
  }

  /** The stack now shared. */
  get stack(): Stack {
    if (!this.#stack) throw new Error("the shared stack is not booted");
    return this.#stack;
  }

  /** Boots the first stack (or a fresh one, the one before shut down). */
  async start(): Promise<Stack> {
    return this.replace(await this.#boot());
  }

  /** `s` is shared from now on; the one before is shut down. */
  async replace(s: Stack): Promise<Stack> {
    const old = this.#stack;
    this.#stack = s;
    this.#kept = new Set(s.kernel.processes().filter((p) => p.running).map((p) => p.pid));
    if (old && old !== s) await shutDown(old);
    return s;
  }

  /** After a test (`failed`: whether it did): the stack the next test is to use, clean, at the Supervisor's prompt. */
  async tidy(failed: boolean): Promise<Stack> {
    if (!failed && (await this.#clean())) return this.stack;
    return this.start();
  }

  /** Ends what the test left running, and waits for the prompt and for the console to be still (a line typed ahead and not read is run then). */
  async #clean(): Promise<boolean> {
    const s = this.stack;
    const extra = () => s.kernel.processes().filter((p) => p.running && !this.#kept.has(p.pid));
    const atPrompt = () => s.host.output().endsWith("\n*");
    if (extra().length === 0 && atPrompt()) return true;
    const killed = new Set<number>();
    let shown = "", still = 0, probed = false;
    for (const until = Date.now() + this.#ms; Date.now() < until; await pause(10)) {
      // (Each once: a child started as its parent was killed is killed in its turn.)
      for (const p of extra()) if (!killed.has(p.pid)) { killed.add(p.pid); s.kernel.signal(p.pid, 9); }
      const now = s.host.output();
      still = now === shown ? still + 10 : 0;
      shown = now;
      if (extra().length === 0 && still >= 100) {
        if (atPrompt()) return true;
        // (Still, and nothing left but the Supervisor, whose prompt something printed after: an empty line has it again.)
        if (!probed) { probed = true; s.host.type("\r"); still = 0; }
      }
    }
    return false;
  }
}
