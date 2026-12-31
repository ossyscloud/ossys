// Named Unix-domain sockets (net-local.ts) and pseudo-terminals (pty.ts), without a kernel:
// the kernel's own socket pairs and a stand-in for its process interface.
import { describe, expect, it } from "vitest";
import { err, FsReadiness, ok, type Caller, type FsDescriptor, type FsDescriptorImpl, type KernelProcess } from "@ossys/abi";
import { createSocketPair } from "../../kernel/src/pipe.ts";
import { createLocal } from "../src/net-local.ts";
import { PTY, Pty } from "../src/pty.ts";

const as = (pid: number): Caller => ({ id: pid, kind: "process", name: "test", onInterrupt: () => () => {} });
const bytes = (s: string) => new TextEncoder().encode(s);
const str = (r: { ok: boolean; value?: unknown }) => new TextDecoder().decode((r as { value: Uint8Array }).value);

/** The kernel's process interface, as far as these need it: socket pairs, and a record of signals sent. */
function kernel() {
  const signals: [number, number][] = [];
  const procs = {
    socketPairAsync: async (datagram: boolean) => createSocketPair(datagram).map((end) => Object.assign(end, { dropAsync: async () => end.drop?.() })),
    killAsync: async (pid: number, sig: number) => { signals.push([pid, sig]); return ok(undefined); },
    terminalAccessAsync: async () => "allowed" as const,
  } as unknown as KernelProcess;
  return { procs, signals };
}

describe("named Unix-domain sockets", () => {
  it("connect to a listener, which accepts, with backlog, credentials and names", async () => {
    const local = createLocal(async () => kernel().procs);
    expect(await local.connect("fs:16:5", bytes(""), 1, false, as(7))).toEqual(err("connection-refused"));
    const l = (await local.listen("fs:16:5", bytes("/tmp/s\0"), 1, 1, as(3))) as { ok: true; value: FsDescriptorImpl };
    expect(l.ok).toBe(true);
    expect(await local.listen("fs:16:5", bytes("/tmp/s\0"), 1, 1, as(4))).toEqual(err("address-in-use"));
    expect(await local.connect("fs:16:5", bytes(""), 5, false, as(7))).toEqual(err("invalid")); // (another kind: EPROTOTYPE)
    const listener = l.value;
    expect(await listener.accept!(false, as(3))).toEqual(err("again"));
    expect((await listener.poll!(FsReadiness.readable, 0, as(3))).ok && 0).toBe(0);
    const c1 = await local.connect("fs:16:5", bytes(""), 1, false, as(7));
    expect(c1.ok && c1.value.peerPid === 3 && str({ ok: true, value: c1.value.peerName })).toBe("/tmp/s\0");
    expect(await listener.poll!(FsReadiness.readable, 0, as(3))).toEqual(ok({ ready: FsReadiness.readable, bytes: 0 }));
    // A backlog of 1 lets two wait; a third that may not wait is told to try again.
    expect((await local.connect("fs:16:5", bytes("\0me"), 1, false, as(8))).ok).toBe(true);
    expect(await local.connect("fs:16:5", bytes(""), 1, false, as(9))).toEqual(err("again"));
    const a1 = await listener.accept!(false, as(3));
    expect(a1.ok && a1.value.peerPid).toBe(7);
    // The two ends are connected.
    const mine = c1.ok ? (c1.value.end as unknown as FsDescriptorImpl) : null;
    await mine!.write(bytes("hello"), as(7));
    expect(a1.ok && str(await (a1.value.end as unknown as FsDescriptorImpl).read(10, as(3)))).toBe("hello");
    // Closing the listener refuses the connection still waiting, and frees the name.
    const waiting = (await local.connect("fs:16:5", bytes(""), 1, false, as(9))) as { ok: true; value: { end: FsDescriptor } };
    listener.drop!();
    expect(await (waiting.value.end as unknown as FsDescriptorImpl).read(10, as(9))).toEqual(ok(new Uint8Array(0)));
    expect(await local.connect("fs:16:5", bytes(""), 1, false, as(7))).toEqual(err("connection-refused"));
    expect((await local.listen("fs:16:5", bytes("/tmp/s\0"), 1, 1, as(4))).ok).toBe(true);
  });

  it("from a confined personality's names, reach OSSys's own listeners only under the directories its reach names for sockets", async () => {
    // (The kernel puts a confined program's keys within its personality's names, "<name>\0<key>".)
    const asked: string[] = [];
    const personalities = async () => ({ confinementAsync: async (name: string) => { asked.push(name); return ok({ interfaces: [["ossys:net/local", ["connect@", "connect-out=/tmp/.X11-unix/"]]], files: [], starts: [], commands: [] }); } }) as never;
    const local = createLocal(async () => kernel().procs, personalities);
    for (const [key, path] of [["fs:16:1", "/tmp/.X11-unix/X0"], ["fs:16:2", "/tmp/tmux-1000/default"], ["fs:16:3", "/tmp/.X11-unix/../tmux"], ["@/tmp/.X11-unix/X0", "\0/tmp/.X11-unix/X0"]] as const) {
      expect((await local.listen(key, bytes(`${path}\0`), 1, 4, as(3))).ok).toBe(true);
    }
    expect((await local.listen("linux\0fs:16:9", bytes("/tmp/own\0"), 1, 4, as(5))).ok).toBe(true);
    const tries = await Promise.all(["linux\0fs:16:1", "linux\0fs:16:2", "linux\0fs:16:3", "linux\0@/tmp/.X11-unix/X0", "linux\0fs:16:9", "linux\0fs:16:8"].map(async (k) => (await local.connect(k, bytes(""), 1, false, as(7))).ok));
    expect(tries).toEqual([true, false, false, false, true, false]);
    expect(asked).toEqual(["linux"]);
  });

  it("from a confined personality's names, reach there only the task its rule names, and are named as the personality's to it", async () => {
    const personalities = async () => ({ confinementAsync: async () => ok({ interfaces: [["ossys:net/local", ["connect@", "connect-out=/tmp/.X11-unix/=Xossys"]]], files: [], starts: [], commands: [] }) }) as never;
    const procs = Object.assign(kernel().procs, { listAsync: async () => [{ pid: 3, name: "Xossys" }, { pid: 4, name: "spy" }] });
    const local = createLocal(async () => procs, personalities);
    const l = (await local.listen("fs:16:1", bytes("/tmp/.X11-unix/X0\0"), 1, 4, as(3))) as { ok: true; value: FsDescriptorImpl };
    expect((await local.listen("fs:16:2", bytes("/tmp/.X11-unix/X1\0"), 1, 4, as(4))).ok).toBe(true);
    const x = await local.connect("linux\0fs:16:1", bytes(""), 1, false, as(7));
    expect(x.ok).toBe(true);
    // (On the desktop Services listens, a module, and starts Xossys at the first connection.)
    expect((await local.listen("fs:16:3", bytes("/tmp/.X11-unix/X2\0"), 1, 4, { id: 4, kind: "module", name: "Services", onInterrupt: () => () => {} })).ok).toBe(true);
    expect((await local.connect("linux\0fs:16:3", bytes(""), 1, false, as(7))).ok).toBe(true);
    expect((await local.connect("linux\0fs:16:2", bytes(""), 1, false, as(7))).ok).toBe(false);
    const a = await l.value.accept!(false, as(3));
    expect(a.ok && str({ ok: true, value: a.value.peerName })).toBe("\0ossys-confined:linux");
  });

  it("the WireGuard tunnel's socket is the modules' alone: a program may neither listen nor connect there", async () => {
    const local = createLocal(async () => kernel().procs);
    const module: Caller = { id: 1, kind: "module", name: "Services", onInterrupt: () => () => {} };
    expect(await local.listen("@ossys-tunnel", bytes("\0ossys-tunnel"), 1, 4, as(3))).toEqual(err("access"));
    expect((await local.listen("@ossys-tunnel", bytes("\0ossys-tunnel"), 1, 4, module)).ok).toBe(true);
    expect(await local.connect("@ossys-tunnel", bytes(""), 1, false, as(7))).toEqual(err("access"));
    // (The service Carrier's socket, under the same name, is a module's alone too: a program there could make requests past the caller's checks, or be handed programs' requests.)
    expect([await local.listen("@ossys-tunnel-http", bytes("\0ossys-tunnel-http"), 1, 4, as(3)), await local.connect("@ossys-tunnel-http", bytes(""), 1, false, as(7))]).toEqual([err("access"), err("access")]);
    expect((await local.connect("@ossys-tunnel", bytes(""), 1, false, { ...module, name: "Net" })).ok).toBe(true);
  });
});

describe("pseudo-terminals", () => {
  it("carry output to the master and the master's typing to the slave, through the line discipline", async () => {
    const { procs, signals } = kernel();
    let gone = false;
    const pty = new Pty(0, procs, () => {}, () => { gone = true; });
    const master = pty.master();
    expect(pty.slave()).toEqual(err("io")); // locked until unlockpt
    expect(master.control!(PTY.TIOCSPTLCK, 0, as(2))).toEqual(ok(0));
    expect(master.control!(PTY.TIOCGPTN, 0, as(2))).toEqual(ok(0));
    const slave = (pty.slave() as { value: FsDescriptorImpl }).value;
    await slave.write(bytes("hi\n"), as(5));
    expect(str(await master.read(64, as(2)))).toBe("hi\r\n");
    await master.write(bytes("ls\r"), as(2));
    expect(str(await slave.read(64, as(5)))).toBe("ls\n");
    expect(str(await master.read(64, as(2)))).toBe("ls\r\n"); // the echo
    // A session takes it as its controlling terminal; a resize from the master is SIGWINCH for its group.
    expect(slave.control!(0x540e, 5, as(5))).toEqual(ok(0));
    const t = await master.getTerminal(as(2));
    if (!t.ok) throw new Error(t.error);
    expect(t.value.foreground).toBe(5);
    master.setTerminal({ ...t.value, rows: 30, cols: 100 }, as(2));
    expect(await slave.getTerminal(as(5))).toMatchObject(ok({ rows: 30, cols: 100 }));
    expect(signals).toContainEqual([-5, 28]);
    // Raw mode, VMIN 0 and VTIME 0: a read takes what there is, at once.
    const now = await slave.getTerminal(as(5));
    if (!now.ok) throw new Error(now.error);
    const cc = now.value.cc.slice();
    cc[5] = 0; // VTIME
    cc[6] = 0; // VMIN
    slave.setTerminal({ ...now.value, lflag: 0, cc }, as(5));
    expect(await slave.read(64, as(5))).toEqual(ok(new Uint8Array(0)));
    // Closing the master hangs the slave up: end of file, EIO on writing, SIGHUP for the session.
    master.drop!();
    expect(await slave.read(64, as(5))).toEqual(ok(new Uint8Array(0)));
    expect(await slave.write(bytes("x"), as(5))).toEqual(err("io"));
    expect(signals).toContainEqual([-5, 1]);
    expect(gone).toBe(false);
    slave.drop!();
    expect(gone).toBe(true);
  });

  it("tell the master when every slave has gone: what is left is read, then EIO", async () => {
    const { procs } = kernel();
    const pty = new Pty(3, procs, () => {}, () => {});
    const master = pty.master();
    master.control!(PTY.TIOCSPTLCK, 0, as(2));
    const slave = (pty.slave() as { value: FsDescriptorImpl }).value;
    await slave.write(bytes("bye"), as(5));
    slave.drop!();
    expect(await master.poll!(FsReadiness.readable, 0, as(2))).toEqual(ok({ ready: FsReadiness.readable | FsReadiness.writable | FsReadiness.hangUp, bytes: 3 }));
    expect(str(await master.read(64, as(2)))).toBe("bye");
    expect(await master.read(64, as(2))).toEqual(err("io"));
  });
});
