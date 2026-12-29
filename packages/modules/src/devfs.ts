// DevFS: the device files programs expect under /dev: null, zero, full, random, urandom, and
// tty and console (the system console), and dsp (the sound device). dsp is only named here:
// the POSIX personality makes an open of /dev/dsp a stream of the Audio module, so
// a program that reaches it any other way (a WASI program) is told it cannot be used. ptmx and
// the directory pts are the pseudo-terminals (pty.ts): opening ptmx makes one, and
// pts lists those there are. tty1, tty2... are the desktop's terminal windows (tty.ts's table).
// log is not a device but the socket the system log listens on: a fixed socket node the
// Log service's receiver is bound under, where musl's syslog() sends its datagrams.
// Every device has Linux's number (device-number: null 1:3, tty 5:0, console 5:1, /dev/pts/N 136:N...).
import { err, FsOpenFlags, ok, type FsDescriptor, type FsDescriptorImpl, type FsDirEntry, type FsFsStat, type FsErrno, type FsStat, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";
import { MOST, offerPtys, Pty, PTS_INO } from "./pty.ts";
import { deviceNumber, terminalsOf, TTY_INO } from "./tty.ts";
import { treesOf } from "./trees.ts";

// (New names go at the end: a device's inode number is its place in this list.)
const NAMES = ["console", "full", "null", "random", "tty", "urandom", "zero", "dsp", "ptmx"] as const;
/** /dev/pts's inode. */
const PTS_DIR_INO = 0x800n;
/** /dev/log, the system log's socket. */
const LOG = "log";
const logNode: FsStat = { kind: "socket", size: 0n, mtimeNs: 0n, mode: 0o666, ino: 0x900n, dev: 3n, nlink: 1 };
type Name = (typeof NAMES)[number];
/** Each device's number, as Linux has it (Documentation/admin-guide/devices.txt). */
const NUMBERS: Record<Name, bigint> = {
  console: deviceNumber(5, 1), full: deviceNumber(1, 7), null: deviceNumber(1, 3), random: deviceNumber(1, 8), tty: deviceNumber(5, 0),
  urandom: deviceNumber(1, 9), zero: deviceNumber(1, 5), dsp: deviceNumber(14, 3), ptmx: deviceNumber(5, 2),
};

/** DevFS's device number (the image is 2, MemFS volumes 16 and up). */
const DEV = 3n;
const statFs = (): Result<FsFsStat, FsErrno> => ok({ fsType: "devfs", label: "devfs", dev: DEV, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false });
const charDevice = (name: Name): FsStat => ({ kind: "character-device", size: 0n, mtimeNs: 0n, mode: 0o666, ino: BigInt(NAMES.indexOf(name) + 2), dev: DEV, nlink: 1 });
const notDir = {
  readDir: () => err("notdir" as const), openAt: () => err("notdir" as const), statAt: () => err("notdir" as const),
  createDirAt: () => err("notdir" as const), unlinkAt: () => err("notdir" as const), removeDirAt: () => err("notdir" as const),
  renameAt: () => err("notdir" as const), setTimeAt: () => err("notdir" as const), setModeAt: () => err("notdir" as const),
};

function device(name: Exclude<Name, "tty" | "console" | "ptmx">): FsDescriptorImpl {
  return {
    ...notDir,
    read(len): Result<Uint8Array, FsErrno> {
      if (name === "dsp") return err("notsup");
      if (name === "null") return ok(new Uint8Array(0));
      const out = new Uint8Array(Math.min(len, 1 << 16));
      if (name === "random" || name === "urandom") crypto.getRandomValues(out);
      return ok(out);
    },
    write: (data) => (name === "full" ? err("nospc") : name === "dsp" ? err("notsup") : ok(data.length)),
    seek: () => ok(0n),
    stat: () => ok(charDevice(name)),
    deviceNumber: () => ok(NUMBERS[name]),
    statFs,
    setSize: () => ok(undefined),
    waitReadable: () => ok(true), getTerminal: () => err("notty"),
    setTerminal: () => err("notty"),
  };
}

export default {
  manifest: {
    title: "DevFS", version: "0.3.5", kind: "js", entry: "modules/devfs", isolation: "kernel",
    exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:io/console@0.1", "ossys:kernel/process@0.2"],
  },
  async init(ctx) {
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const con = await ctx.lookup("ossys:io/console@0.1");
    const procs = await ctx.lookup("ossys:kernel/process@0.2");

    // The pseudo-terminals there are, by number.
    const ptys = new Map<number, Pty>();
    const ptsDir: FsStat = { kind: "directory", size: 0n, mtimeNs: 0n, mode: 0o755, ino: PTS_DIR_INO, dev: DEV, nlink: 1 };
    // Each one's mode, as chmod left it (0620 to begin with: xterm, like other terminal programs, sets its own).
    const ptsModes = new Map<number, number>();
    // And when each was made, as its time (each one's its own: FileSwitch tells a number used again from the one a confined program made).
    const ptsBorn = new Map<number, bigint>();
    let made = 0n;
    const ptsEntry = (n: number): FsStat => ({ kind: "character-device", size: 0n, mtimeNs: ptsBorn.get(n) ?? 0n, mode: ptsModes.get(n) ?? 0o620, ino: PTS_INO + BigInt(n), dev: DEV, nlink: 1 });
    // The desktop's terminal windows, /dev/ttyN (the Wimp numbers them in the table of terminals).
    const terminals = terminalsOf(ctx.host);
    const ttyEntry = (n: number): FsStat => ({ kind: "character-device", size: 0n, mtimeNs: 0n, mode: 0o620, ino: TTY_INO + BigInt(n), dev: DEV, nlink: 1 });
    /** A name ttyN: N if that window is there, else null. */
    const ttyNumber = (name: string): number | null => {
      const m = /^tty([1-9][0-9]*)$/.exec(name);
      return m && terminals.get(deviceNumber(4, Number(m[1]))) ? Number(m[1]) : null;
    };
    const makePty = (n: number): Pty => {
      const pty = new Pty(n, procs, (m) => ctx.log(m), (gone) => {
        terminals.remove(deviceNumber(136, gone.n), gone.terminal);
        if (ptys.get(gone.n) === gone) { ptys.delete(gone.n); ptsModes.delete(gone.n); ptsBorn.delete(gone.n); }
      }, treesOf(ctx.host));
      ptys.set(n, pty);
      ptsBorn.set(n, BigInt(Date.now()) * 1_000_000n + (made++ % 1_000_000n));
      terminals.add(deviceNumber(136, n), `/dev/pts/${n}`, pty.terminal);
      return pty;
    };
    // A suspended session's pseudo-terminals are made again under their own numbers: made first, then
    // their master opened as /dev/ptmx with the number wanted, then locked as they were.
    const thawing = offerPtys(ctx.host, {
      wanted: -1,
      get: (n) => ptys.get(n),
      make: (saved) => { if (!saved || ptys.has(saved.n)) return false; makePty(saved.n).restore(saved); return true; },
      settle: (n) => ptys.get(n)?.settle(),
    });
    const newPty = (): Result<FsDescriptorImpl, FsErrno> => {
      const thawed = ptys.get(thawing.wanted);
      if (thawed) return ok(thawed.master());
      let n = 0;
      while (ptys.has(n)) n++;
      if (n >= MOST) return err("nospc");
      return ok(makePty(n).master());
    };
    /** A path as a name here: there are no links in /dev, so ".." can be taken off as written. */
    const tidy = (path: string) => {
      const out: string[] = [];
      for (const p of path.split("/")) if (p === "..") out.pop(); else if (p !== "" && p !== ".") out.push(p);
      return out.join("/");
    };
    /** A name under pts/: its number, or null. */
    const ptsNumber = (name: string): number | null => {
      const m = /^pts\/(0|[1-9][0-9]*)$/.exec(name);
      return m ? Number(m[1]) : null;
    };

    const root: FsDescriptorImpl = {
      async openAt(path, flags): Promise<Result<FsDescriptorImpl | FsDescriptor, FsErrno>> {
        const name = tidy(path);
        if (name === "" || name === ".") return flags & (FsOpenFlags.write | FsOpenFlags.truncate) ? err("isdir") : ok(root);
        if (name === "pts") return flags & (FsOpenFlags.write | FsOpenFlags.truncate) ? err("isdir") : ok(pts);
        // (A socket's name is not a file to open: ENXIO, as on Linux.)
        if (name === LOG) return err("nxio");
        const n = ptsNumber(name);
        if (n !== null) {
          const pty = ptys.get(n);
          if (!pty) return err("noent");
          if (flags & FsOpenFlags.directory) return err("notdir");
          return pty.slave();
        }
        const t = ttyNumber(name);
        if (t !== null) return flags & FsOpenFlags.directory ? err("notdir") : ok(terminals.get(deviceNumber(4, t))!.open());
        if (!(NAMES as readonly string[]).includes(name)) return err(flags & FsOpenFlags.create ? "perm" : "noent");
        if (flags & FsOpenFlags.directory) return err("notdir");
        // The terminal is the Console module's own object, handed straight to the caller.
        if (name === "tty" || name === "console") return ok(await con.openAsync());
        if (name === "ptmx") return newPty();
        return ok(device(name as Exclude<Name, "tty" | "console" | "ptmx">));
      },
      statAt(path): Result<FsStat, FsErrno> {
        const name = tidy(path);
        if (name === "" || name === ".") return ok({ kind: "directory", size: 0n, mtimeNs: 0n, mode: 0o755, ino: 1n, dev: DEV, nlink: 1 });
        if (name === "pts") return ok(ptsDir);
        if (name === LOG) return ok(logNode);
        const n = ptsNumber(name);
        if (n !== null) return ptys.has(n) ? ok(ptsEntry(n)) : err("noent");
        const t = ttyNumber(name);
        if (t !== null) return ok(ttyEntry(t));
        const i = (NAMES as readonly string[]).indexOf(name);
        // (A path that goes on past a device: the device is not a directory.)
        if (i < 0) return (NAMES as readonly string[]).includes(name.split("/")[0]!) ? err("notdir") : err("noent");
        return ok(charDevice(name as Name));
      },
      /** The device a name stands for: what a stat of it would say as st_rdev. */
      deviceNumberAt(path): Result<bigint, FsErrno> {
        const name = tidy(path);
        if (name === "" || name === "." || name === "pts" || name === LOG) return err("notsup");
        const n = ptsNumber(name);
        if (n !== null) return ptys.has(n) ? ok(deviceNumber(136, n)) : err("noent");
        const t = ttyNumber(name);
        if (t !== null) return ok(deviceNumber(4, t));
        return (NAMES as readonly string[]).includes(name) ? ok(NUMBERS[name as Name]) : err("noent");
      },
      statFs,
      stat: () => ok({ kind: "directory", size: 0n, mtimeNs: 0n, mode: 0o755, ino: 1n, dev: DEV, nlink: 1 }),
      readDir: (): Result<FsDirEntry[], FsErrno> => ok([
        ...NAMES.map((name, i): FsDirEntry => ({ name, kind: "character-device", ino: BigInt(i + 2) })), { name: "pts", kind: "directory", ino: PTS_DIR_INO }, { name: LOG, kind: "socket", ino: logNode.ino },
        ...terminals.windows().map((n): FsDirEntry => ({ name: `tty${n}`, kind: "character-device", ino: TTY_INO + BigInt(n) })),
      ]),
      read: () => err("isdir"), write: () => err("isdir"), seek: () => err("isdir"), setSize: () => err("isdir"),
      // (The log's socket is always there: making it again finds it, as a listener that binds there expects. Nothing else may be made.)
      makeNodeAt: (path) => (tidy(path) === LOG ? err("exist") : err("perm")),
      createDirAt: () => err("perm"), unlinkAt: () => err("perm"), removeDirAt: () => err("perm"), renameAt: () => err("perm"), setTimeAt: () => err("perm"),
      // Only a pseudo-terminal's mode may be changed (chmod /dev/pts/N); the devices' are fixed.
      setModeAt(path, mode): Result<void, FsErrno> {
        const name = tidy(path);
        const n = ptsNumber(name);
        if (n !== null) {
          if (!ptys.has(n)) return err("noent");
          ptsModes.set(n, mode & 0o7777);
          return ok(undefined);
        }
        return name === "pts" || name === LOG || name === "" || name === "." || (NAMES as readonly string[]).includes(name) || ttyNumber(name) !== null ? err("perm") : err("noent");
      },
      waitReadable: () => ok(true), getTerminal: () => err("notty"), setTerminal: () => err("notty"),
    };

    /** /dev/pts: a directory of the pseudo-terminals there are now. */
    const pts: FsDescriptorImpl = {
      ...root,
      openAt: (path, flags, mode, caller) => root.openAt(`pts/${path}`, flags, mode, caller),
      statAt: (path, caller) => (path === "" || path === "." ? ok(ptsDir) : root.statAt(`pts/${path}`, caller)),
      deviceNumberAt: (path, caller) => root.deviceNumberAt!(`pts/${path}`, caller),
      setModeAt: (path, mode, caller) => (path === "" || path === "." ? err("perm") : root.setModeAt(`pts/${path}`, mode, caller)),
      makeNodeAt: () => err("perm"),
      stat: () => ok(ptsDir),
      readDir: () => ok([...ptys.keys()].sort((a, b) => a - b).map((n): FsDirEntry => ({ name: String(n), kind: "character-device", ino: PTS_INO + BigInt(n) }))),
    };

    const offered = await fileswitch.registerAsync("devfs", root as never);
    if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
    return { async final() { await fileswitch.unregisterAsync("devfs"); } };
  },
} satisfies ModuleDefinition;
