// Runs in a worker thread: makes blocking calls on the ring and reports what came back.
import { parentPort, workerData } from "node:worker_threads";
import { RingConn } from "../../src/client.ts";

const conn = new RingConn(workerData.sab as SharedArrayBuffer);
const results: string[] = [];
for (let i = 0; i < workerData.calls; i++) {
  const args = new Uint8Array(workerData.size).fill(i & 0xff);
  const reply = conn.call(i + 1, i, args);
  results.push(`${reply.status}:${reply.payload.length}:${reply.payload[0] ?? -1}`);
}
parentPort!.postMessage(results);
