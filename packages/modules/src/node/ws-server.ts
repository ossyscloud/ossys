// A small WebSocket server (RFC 6455) of our own, for trying programs' WebSockets in tests: Node has
// a WebSocket client and no server, and nothing is fetched for one. What it does is chosen by the path:
//
//   /echo           sends each message back as it came (text as text, binary as binary)
//   /headers        sends one text message: the handshake's headers as JSON, then echoes
//   /close?code=N&reason=R   closes at once with that code and reason
//   /flood?n=N&size=S        sends N binary messages of S bytes (each filled with its number), then echoes
//   /sink           reads nothing at all (the TCP connection backs up), for a sender held back
//
// A client that offers subprotocols is given the first of them that is in `protocols`.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface WsServer {
  port: number;
  /** The paths connected to, in order. */
  seen: string[];
  close(): Promise<void>;
}

function frame(opcode: number, payload: Uint8Array): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff]) : Buffer.alloc(10);
  if (n >= 65536) { head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}

/** Starts the server on loopback (any free port). */
export async function startWsServer(protocols: string[] = ["chat", "superchat"]): Promise<WsServer> {
  const seen: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((_req, res) => { res.writeHead(426); res.end("WebSocket only\n"); });
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const url = new URL(req.url ?? "/", "http://x");
    seen.push(url.pathname);
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") { socket.destroy(); return; }
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    const chosen = offered.find((p) => protocols.includes(p));
    socket.write([
      "HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}`,
      ...(chosen ? [`Sec-WebSocket-Protocol: ${chosen}`] : []), "", "",
    ].join("\r\n"));
    const send = (opcode: number, payload: Uint8Array) => { if (!socket.destroyed) socket.write(frame(opcode, payload)); };
    /** A close frame has been sent (one only: a second is a breach Chromium fails the connection for). */
    let closing = false;
    const closeWith = (code: number, reason: string) => {
      closing = true;
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code, 0);
      body.write(reason, 2);
      send(8, body);
    };
    if (url.pathname === "/sink") { socket.pause(); return; }
    if (url.pathname === "/close") { closeWith(Number(url.searchParams.get("code") ?? 1000), url.searchParams.get("reason") ?? ""); }
    if (url.pathname === "/headers") send(1, Buffer.from(JSON.stringify(req.headers)));
    if (url.pathname === "/flood") {
      const n = Number(url.searchParams.get("n") ?? 1), size = Number(url.searchParams.get("size") ?? 1);
      for (let i = 0; i < n; i++) send(2, Buffer.alloc(size, i & 0xff));
    }
    // Reading: frames are masked; fragments joined; pings answered; a close answered and the connection ended.
    let held = Buffer.alloc(0);
    let message: Buffer[] = [];
    let kind = 0;
    socket.on("data", (d: Buffer) => {
      held = Buffer.concat([held, d]);
      for (;;) {
        if (held.length < 2) return;
        const fin = (held[0]! & 0x80) !== 0, opcode = held[0]! & 0x0f;
        let n = held[1]! & 0x7f, at = 2;
        if (n === 126) { if (held.length < 4) return; n = held.readUInt16BE(2); at = 4; }
        else if (n === 127) { if (held.length < 10) return; n = Number(held.readBigUInt64BE(2)); at = 10; }
        if (held.length < at + 4 + n) return;
        const mask = held.subarray(at, at + 4);
        const payload = Buffer.from(held.subarray(at + 4, at + 4 + n));
        for (let i = 0; i < n; i++) payload[i]! ^= mask[i & 3]!;
        held = held.subarray(at + 4 + n);
        if (opcode === 9) { send(10, payload); continue; }
        if (opcode === 10) continue;
        if (opcode === 8) {
          if (!closing) { closing = true; send(8, payload); }
          socket.end();
          return;
        }
        if (opcode !== 0) kind = opcode;
        message.push(payload);
        if (!fin) continue;
        const whole = Buffer.concat(message);
        message = [];
        if (url.pathname !== "/close") send(kind, whole);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as { port: number }).port,
    seen,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}
