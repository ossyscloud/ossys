// Lets the real process worker run in a Node worker thread (host.ts): gives it the little of the
// browser's worker scope that it uses.
import { parentPort } from "node:worker_threads";

const scope: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(message: unknown): void } = {
  onmessage: null,
  postMessage: (message) => parentPort!.postMessage(message),
};
(globalThis as unknown as { self: typeof scope }).self = scope;
// (A recording run, packages/cli/src/freeze-list.ts, names a file for the stacks the personality notes: written at once,
// since a worker that waits in the kernel and is then ended never flushes its console, and a program may have sent its
// standard error to /dev/null, as top does.)
const recordTo = process.env.OSSYS_FREEZE_RECORD_FILE;
if (recordTo) {
  const { appendFileSync } = await import("node:fs");
  const log = console.log.bind(console);
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("ossys-freeze-record ")) appendFileSync(recordTo, `${args[0]}\n`);
    else log(...args);
  };
}
parentPort!.on("message", (data) => scope.onmessage?.({ data }));
await import("../process-worker.ts");
parentPort!.postMessage({ type: "ready" });
