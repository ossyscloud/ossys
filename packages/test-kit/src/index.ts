// @ossys/test-kit: the base's test helpers that the components' tests use, so that a component's tests,
// in its own repository, are run from a base checkout and import nothing of the base's by a relative path.
//
//   @ossys/test-kit             the whole stack in Node (bootStack), the conformance harness, the stand-ins for the page's
//                               audio and for the relay, the network tests' helpers, Python's files, pixel surfaces, a
//                               personality's manifest read as the system reads it, and where the base's build outputs are
//   @ossys/test-kit/e2e         Playwright: booting the desktop, a Terminal window and a command in it, the Filer's viewers
//   @ossys/test-kit/checkpoint  Vitest: a program frozen in one whole stack and thawed in another
//
// The package has no dependencies of its own: what it gives from other packages it takes by relative paths into them,
// where their own imports are resolved, so it needs no node_modules of its own. Its helpers stay where the base's tests
// have always had them (packages/personalities/test, packages/modules/test, ...); these are the names others use.
import { root } from "../../personalities/conformance/harness.ts";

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
