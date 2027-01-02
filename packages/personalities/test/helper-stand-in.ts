// A stand-in for OSSys Helper and its models (tools/ossys-helper/MODELS.md), in place of the browser's WebSockets to port 7678:
// it says yes to every pairing, shows by its proof that it knows the token, and answers as `answer` has it.
import { createHash, createHmac } from "node:crypto";
import type { WebSocketLike } from "@ossys/kernel";

const TOKEN = "stand-in-token-0123456789-0123456789-0123456", ID = "0123456789abcdef";
type Reply = [number, object | string][];

export class HelperStandIn {
  /** Whether the app runs; which jobs it has said yes to; what it was asked, and how many connections were closed on an unfinished answer. */
  running = false;
  jobs: string[] = [];
  asked: Record<string, unknown>[] = [];
  left = 0;
  /** What is answered: PIECEs, then DONE or FAILED (its code first in the text); nothing after a piece alone. */
  answer: (q: Record<string, unknown>) => Reply = () => [];

  webSocket(url: string): WebSocketLike {
    const ws = { binaryType: "", onopen: null, onmessage: null, onclose: null, onerror: null } as unknown as WebSocketLike & Record<"onopen" | "onclose" | "onmessage", ((e: unknown) => void) | null>;
    let closed = false, open = false;
    const later = (f: () => void) => setTimeout(() => { if (!closed) f(); }, 1);
    const give = (data: unknown) => later(() => ws.onmessage?.({ data }));
    const frame = (op: number, id: number, payload: Buffer | string) => { const h = Buffer.alloc(5); h[0] = op; h.writeUInt32LE(id, 1); const b = Buffer.concat([h, Buffer.from(payload as string)]); give(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
    const say = (o: object) => give(JSON.stringify(o));
    ws.close = () => { if (closed) return; closed = true; if (open) this.left++; setTimeout(() => ws.onclose?.({ code: 1000 }), 1); };
    let parts: Buffer[] = [], good = false;
    ws.send = (data: unknown) => {
      if (url.endsWith("/ossys-helper")) {
        const m = JSON.parse(String(data)) as { type: string; id?: string; proof?: string };
        if (m.type === "hello") say({ type: "hello", version: "0.2.14", protocols: [1], nonce: "bm9uY2U=", jobs: { network: { protocols: [1] }, models: { protocols: [1] } } });
        if (m.type === "services") say({ type: "services", services: [{ name: "network", title: "Network", on: false }, { name: "models", title: "Models", on: true }] });
        if (m.type === "pair") {
          const mine = m.id === ID && m.proof === createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update("OSSys Helper site 1\0bm9uY2U=").digest("base64");
          this.jobs = ["models"];
          say({ type: "number", number: "123 456" });
          setTimeout(() => say({ type: "paired", id: ID, ...(mine ? {} : { token: TOKEN }) }), 500); // (as a person takes a moment)
        }
        return;
      }
      const b = Buffer.from(data as Uint8Array), id = b.readUInt32LE(1), payload = b.subarray(5);
      if (b[0] === 0x0c) frame(0x8c, 0, createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update("OSSys Helper proof 1\0").update(payload.subarray(0, 32)).digest());
      else if (b[0] === 0x01) { good = payload.subarray(1).toString() === TOKEN && this.jobs.includes(url.includes("models") ? "models" : "network"); if (good) frame(0x81, 0, '{"version":1,"name":"stand-in"}'); else frame(0x8f, 0, "\x09\0no"); }
      else if (good && b[0] === 0x10) frame(0x90, id, JSON.stringify({ ollama: true, loaded: null, models: [{ name: "small:4b", title: "Small", maker: "nobody", size: 5, context: 4096, tools: true, pictures: true, thinks: true,
        options: [{ name: "context", title: "How much it can hold", about: "In tokens.", values: [{ value: "4096", title: "4,096" }, { value: "8192", title: "8,192" }], value: "4096" }] }] }));
      else if (good && b[0] === 0x11) {
        parts.push(payload.subarray(1));
        if (payload[0]! & 1) return;
        const q = JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>;
        parts = [];
        this.asked.push(q);
        open = true;
        for (const [op, text] of this.answer(q)) { frame(op, id, typeof text === "string" ? text : JSON.stringify(text)); if (op !== 0x91) later(() => { open = false; }); }
      }
    };
    setTimeout(() => { if (this.running) ws.onopen?.({}); else { closed = true; ws.onclose?.({ code: 1006 }); } }, 1);
    return ws;
  }
}
