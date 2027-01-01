// The Personalities module: the ways OSSys runs programs of different kinds,
// each described by a manifest, `/usr/lib/personalities/<name>.json`, and turned on or off in Configure ▸ System (the
// stored option `personalities.off`, names comma-separated, kept in Boot.json).
//
// Two kinds. An in-worker personality (POSIX, WASI, Node) is a shim of the system's that answers a program's imports in
// its worker: the kernel picks it from the program's imports (`pickPersonality`), and asks this module, only for one
// that is not POSIX, whether it is turned off (`refused`); a refused process only writes why, and ends (126). A confined
// personality (an emulator, say, which a component brings) is an ordinary program started for the files it recognises:
// the kernel asks `recognise`, only for a file that is neither WebAssembly nor a "#!" script, at a start by path, and
// the POSIX personality at execve and posix_spawn; the answer is the words the file is started with, as a "#!" line's.
// Turned off, its rules still match, but what they start says it is off and fails. POSIX cannot be turned off. Turning
// one off refuses new starts only.
//
// A confined personality (`kind` "confined", with its `reach`) is one that CAN be confined: its programs run as any other
// of the user's do, reaching what they reach, unless the user has chosen to confine it (ADR 0138): Configure ▸ System's
// "Confine its programs", the stored option `personalities.confined` (names comma-separated, kept in Boot.json). Then
// the kernel holds each entry into it to its reach, as `confinement` answers. Read at each start, so a change applies
// to programs started from then on; those running keep how they started. Whose a personality is (a manifest's
// `group`) is another matter, which this does not touch: a group's files are kept from others by the filing system.
//
// Nothing is read at boot: the manifests are read at the first question, and the option is read from the host's copy
// of the stored options (as the Net module reads network.*) at each, so a change is seen at the next start.
//
// A manifest:
//   name       as `personalities.off` names it ("node"); its file is <name>.json
//   title      for people, the programs it runs ("Node.js programs")
//   version    its own, or "system": the build's (OSSys's version)
//   kind       "in-worker" (`imports`: the import module that marks its programs) or "confined" (`launch`: the words a
//              file it recognises is started with, then the file's path and its arguments; `program`: its program)
//   recognise  (confined) rules, the first that matches winning: `suffix` (names ending so, without regard to case),
//              `extensions` (without the dot), `magic` (hex, at `offset`, under `mask` if given; "\0asm" and "#!" are
//              reserved and never claimed)
//   reach      (confined) what its programs may reach when the user confines it (enforced then): `interfaces`
//              (each one of CONFINABLE's, with the methods listed there), `files` (a path to "ro" or "rw"), `starts`
//              (programs it may start; a directory, every program in it), `starts-made` (true: also what it made itself, in
//              a file it reaches that is not on a read-only filing system, held to the same reach, ADR 0207), `commands` (*commands it may run), `sockets` (with ossys:net/local: directories
//              where its programs may connect to OSSys's own listening sockets, outside its own names: the X display's), `settings`
//              (a setting of its own, "personalities.<name>.…", that names a folder, to "ro" or "rw": the folder it names when a
//              program starts is in the reach too, ADR 0193), and `network`, `clipboard`, `print`.
//   always     (confined) true: its programs are held to the reach whatever the user has chosen, and it is no choice in
//              Configure (`list` leaves it out). For a program whose confinement something else relies on (Angus's commands,
//              ADR 0171): no stored option, which any program may set, takes it away. It may recognise nothing
//   program-for-all  (confined, with a group) its program runs for anyone, held to the reach; the rest stays the group's
//   fixed      true for POSIX: it cannot be turned off
//   note       a line for Configure
import { err, FsOpenFlags, ok, parseGroups, type Caller, type FsDescriptor, type FsFileswitch, type KernelProcess, type SystemConfinement, type SystemPersonality, type SystemPersonalitiesImpl } from "@ossys/abi";
import { OSSYS_BASE_VERSION, type ModuleDefinition } from "@ossys/kernel";
import { lend, loansOf, splitAbsolute, treeOf, unlend } from "./fileswitch.ts";
import { treesOf } from "./trees.ts";

/** The stored option that names the personalities turned off. */
export const OFF_OPTION = "personalities.off";
/** The stored option that names the personalities the user has chosen to confine (ADR 0138). */
export const CONFINE_OPTION = "personalities.confined";
export const MANIFESTS = "usr/lib/personalities";
/** Where Configure lets it be changed, as every refusal says. */
const WHERE = "Configure ▸ System ▸ Personalities";

export interface Rule { suffix?: string[]; extensions?: string[]; magic?: string; offset?: number; mask?: string }
export interface Manifest {
  name: string; title: string; version: string; kind: "in-worker" | "confined";
  imports?: string; program?: string; launch?: string[]; recognise?: Rule[]; fixed?: boolean; note?: string;
  /** The group whose members alone have this personality (its system files are that group's): for anyone else it is not there. */
  group?: string;
  /** Its program runs for anyone, held to the reach (Blink's static programs): recognising files, listing and describing stay the group's. */
  "program-for-all"?: boolean;
  /** Held to the reach whatever `personalities.confined` says. */
  always?: boolean;
  reach?: { interfaces?: string[]; files?: Record<string, "ro" | "rw">; settings?: Record<string, "ro" | "rw">; starts?: string[]; "starts-made"?: boolean; commands?: string[]; sockets?: string[]; network?: boolean; clipboard?: boolean; print?: boolean };
}

/**
 * What a confined personality's programs may call of each interface its reach may name, as the kernel
 * reads it (SystemConfinement's `interfaces`): "name"; "name=a|b", only with a first argument beginning so; "name@", its
 * first argument (a Unix socket's key) taken within the personality's own namespace. An interface not here cannot be
 * named, and nothing not listed is reached: the policy starts from nothing and adds. Left
 * out on purpose: spawn (a program from bytes), terminal-access, watch and list-threads (other processes); the Wimp's
 * options but the theme's and the personality's own (`personalities.<name>.*`, its settings, which Configure may show
 * in a section its manifest names: `personalities.` below is made the personality's own name), a sprite for name-task other than of the personality's own prefix (the Wimp refuses it), power, typing, opening URLs, the computer's files, downloads, the icon bar's editing, terminals, file claims.
 */
export const CONFINABLE: Record<string, string[]> = {
  "ossys:kernel/process": ["list", "times", "stats", "fork", "start-thread", "end-thread", "wake", "exec", "wait", "wait-for", "kill", "set-signals", "signal-origin",
    "queue-signal", "set-high-signals", "take-high-signal", "high-pending", "set-no-child-wait", "get-group", "set-group", "get-session", "new-session", "pipe",
    "socket-pair", "start", "start-child", "name-thread", "watch"],
  "ossys:desktop/wimp": ["create-canvas", "create-canvas-with", "create-box", "create-icon", "show-menu", "show-menu-at", "poll", "poll-input", "use-transfers",
    "take-transfer", "answer-quit", "measure-text", "name-task", "get-option=theme.|personalities.", "claim-files", "choose-file", "ask-file"],
  "ossys:audio/output": ["open-output", "tone", "master-volume", "master-muted", "status"],
  "ossys:net/local": ["listen@", "connect@", "bind-datagram@", "send-datagram@"],
  "ossys:fs/locks": ["new-owner"],
  "ossys:kernel/modules": ["run-command", "areas"],
  "ossys:system/personalities": ["list", "recognise", "refused"],
  // (Not `open`: a token is the one way into a region from outside the tree, and Sync refuses it across a scope's edge
  // anyway; keyed regions and System V's segments are seen only within the tree: ADR 0109.)
  "ossys:sync/regions": ["create", "keyed", "unkeep", "scope", "shm-get", "shm-attach", "shm-stat", "shm-set", "shm-remove", "shm-list"],
};
/** What `network` adds (not the redirects, which are the sign-in's), `clipboard` (to the Wimp, if named) and `print` (a file there is printed). */
const NETWORK: [string, string[]] = ["ossys:net/network", ["create-socket", "resolve", "websocket-open", "http-request", "create-upload", "echo", "status"]];
const CLIPBOARD = ["get-clipboard", "set-clipboard", "watch-clipboard"];
/**
 * What `sockets` adds to ossys:net/local's rules: "connect-out=<dir>/", no method of it (the kernel binds and keeps only
 * methods), which the Net module reads (`confinement`) when a connect within the personality's names finds no one: a
 * listener of an unconfined program bound at a path under <dir> is then reached (the X display's, /tmp/.X11-unix).
 */
export const CONNECT_OUT = "connect-out=";
const PRINT = "/host/print";
/** The devices every confined program has (the POSIX personality answers /dev/tty, /dev/fd and /dev/dsp itself). */
const DEVICES = ["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom"];
/** What `network` lets them read besides: where names are looked up (the Net module answers at 127.0.0.53), and the certificates TLS checks against. */
const NETWORK_FILES = ["/etc/resolv.conf", "/etc/hosts", "/etc/ssl"];

const hex = (s: string) => (/^(?:[0-9a-f]{2})*$/i.test(s) ? Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16)) : null);
const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** A manifest's text checked, or why it is not one. (`file`: its leaf, which must be its name.) */
export function parseManifest(text: string, file: string): Manifest | string {
  let m: Manifest;
  try { m = JSON.parse(text) as Manifest; } catch (e) { return `${file}: not JSON (${String(e)})`; }
  if (!m || typeof m !== "object" || typeof m.name !== "string" || `${m.name}.json` !== file || !/^[a-z0-9_-]+$/.test(m.name)) return `${file}: its name must be its file's, in lower case`;
  if (typeof m.title !== "string" || typeof m.version !== "string") return `${file}: a title and a version are needed`;
  if (m.group !== undefined && (typeof m.group !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(m.group) || m.fixed)) return `${file}: its group is a group's name, and not for one fixed on`;
  if (m.kind === "in-worker") return typeof m.imports === "string" ? m : `${file}: an in-worker personality names its programs' import module`;
  if (m.kind !== "confined") return `${file}: kind is "in-worker" or "confined"`;
  if (m.always !== undefined && typeof m.always !== "boolean") return `${file}: always is true or false`;
  if (m.fixed) return `${file}: only an in-worker personality may be fixed on`;
  if (!strings(m.launch) || !m.launch!.length || !m.launch![0]!.startsWith("/") || !Array.isArray(m.recognise)) return `${file}: a confined personality has launch words and recognise rules`;
  const reach = m.reach ?? {};
  const absolute = (v: unknown) => strings(v) && (v as string[]).every((p) => /^\/[^\0]*[^/]$/.test(p) && !p.split("/").some((c) => c === "." || c === ".."));
  if ((reach.interfaces !== undefined && (!strings(reach.interfaces) || !reach.interfaces.every((i) => i in CONFINABLE))) || (reach.starts !== undefined && !absolute(reach.starts))
    || (reach.commands !== undefined && !strings(reach.commands)) || (reach.sockets !== undefined && !absolute(reach.sockets)) || (reach.files !== undefined && (!absolute(Object.keys(reach.files)) || !Object.values(reach.files).every((v) => v === "ro" || v === "rw")))) {
    return `${file}: its reach names interfaces a confined program may have (${Object.keys(CONFINABLE).join(", ")}), and whole absolute paths`;
  }
  if (reach.settings !== undefined && !Object.entries(reach.settings).every(([k, v]) => k.startsWith(`personalities.${m.name}.`) && (v === "ro" || v === "rw"))) return `${file}: its reach's settings are its own (personalities.${m.name}.…), each "ro" or "rw"`;
  for (const r of m.recognise!) {
    if (!r || typeof r !== "object" || (r.suffix !== undefined && !strings(r.suffix)) || (r.extensions !== undefined && !strings(r.extensions))) return `${file}: a rule's suffix and extensions are lists of text`;
    const magic = r.magic === undefined ? null : hex(r.magic);
    if (r.magic !== undefined && (!magic || !magic.length || (r.mask !== undefined && hex(r.mask)?.length !== magic.length))) return `${file}: a rule's magic (and mask) are hexadecimal, as long as each other`;
    if (!r.suffix && !r.extensions && !magic) return `${file}: a rule matches on something`;
  }
  return m;
}

/** Whether a rule claims a file by its name and first bytes. "\0asm" and "#!" are never claimed (the kernel never asks of them). */
export function matches(rule: Rule, name: string, head: Uint8Array): boolean {
  const lower = name.toLowerCase();
  if (rule.suffix && !rule.suffix.some((s) => lower.endsWith(s.toLowerCase()))) return false;
  if (rule.extensions && !rule.extensions.some((e) => lower.endsWith(`.${e.toLowerCase()}`))) return false;
  if (rule.magic !== undefined) {
    const magic = hex(rule.magic)!, mask = rule.mask === undefined ? null : hex(rule.mask)!, at = rule.offset ?? 0;
    if (head.length < at + magic.length) return false;
    for (let i = 0; i < magic.length; i++) if ((head[at + i]! & (mask ? mask[i]! : 0xff)) !== magic[i]) return false;
  }
  return !(head[0] === 0 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d) && !(head[0] === 0x23 && head[1] === 0x21);
}

/** The names a value of `personalities.off` turns off. */
export const offIn = (value: string) => new Set(value.split(",").map((s) => s.trim()).filter(Boolean));

/**
 * Whether a personality is the user's: one for a group only if the user is in it. `groups` null: nobody said who the
 * user is (a system put together without a user), and every personality is theirs.
 */
export const memberOf = (m: Manifest, groups: Set<string> | null) => !m.group || !groups || groups.has(m.group);

/** What a personality for a group says to someone outside it. */
export const notMember = (m: Manifest) => `${m.title} are for members of the group ${m.group}`;

/** What a personality turned off says. */
export const refusal = (m: Manifest) => `${m.title} are turned off (${WHERE})`;

/** For people: what a personality recognises. */
function recognises(m: Manifest): string {
  if (m.kind === "in-worker") return `programs importing ${m.imports}`;
  return (m.recognise ?? []).map((r) => [r.suffix && `names ending ${r.suffix.join(", ")}`, r.extensions && `.${r.extensions.join(", .")} files`, r.magic && `files beginning ${r.magic}${r.offset ? ` at ${r.offset}` : ""}`].filter(Boolean).join(" and ")).join("; ");
}

export default {
  manifest: {
    title: "Personalities", version: "0.4.3", kind: "js", entry: "modules/personalities", isolation: "kernel",
    exports: ["ossys:system/personalities@0.4.0"], imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.2"],
    commands: [{ name: "personalities", syntax: "*personalities [<name>]", help: "Lists the personalities, on or off; with a name, what it recognises and what its programs may reach." }],
  },
  init(ctx, args = "") {
    // Who the user is, as the other modules are told (user=... groups=name.gid+...): a personality for a group is
    // there only for its members, from the start. Listed, described and confined only for them (but a program for all, confined for anyone); a file of its kind
    // started by anyone else says whose it is.
    const groups = /(?:^|\s)user=/.test(args) ? new Set(parseGroups(/(?:^|\s)groups=(\S+)/.exec(args)?.[1] ?? "").map((g) => g.name)) : null;
    const mine = (m: Manifest) => memberOf(m, groups);
    // Read once, at the first question (nothing at boot). The system's are /usr/lib/personalities's.
    let known: Promise<Manifest[]> | null = null;
    const manifests = () => (known ??= (async () => {
      const fs = await ctx.lookup("ossys:fs/fileswitch@0.3") as FsFileswitch;
      const root = await fs.rootAsync();
      if (!root.ok) return [];
      try {
        const dir = await root.value.openAtAsync(MANIFESTS, FsOpenFlags.read | FsOpenFlags.directory, 0);
        const list = dir.ok ? await dir.value.readDirAsync() : dir;
        if (dir.ok) void dir.value.dropAsync().catch(() => {});
        const names = list.ok ? list.value.map((e) => e.name).filter((n) => n.endsWith(".json")).sort() : [];
        const read = await Promise.all(names.map((n) => readSmall(root.value, `${MANIFESTS}/${n}`)));
        const out: Manifest[] = [];
        for (const [i, n] of names.entries()) {
          const m = read[i] === null ? `${n}: could not be read` : parseManifest(new TextDecoder().decode(read[i]!), n);
          if (typeof m === "string") ctx.log(`/${MANIFESTS}/${m}`, 4);
          else out.push(m);
        }
        // The system's own first (POSIX, then the other in-worker ones), then by name.
        return out.sort((a, b) => Number(!a.fixed) - Number(!b.fixed) || Number(a.kind !== "in-worker") - Number(b.kind !== "in-worker") || (a.name < b.name ? -1 : 1));
      } finally { void root.value.dropAsync().catch(() => {}); }
    })().catch((e: unknown) => { ctx.log(`personalities: ${String(e)}`, 3); known = null; return []; }));
    const off = () => offIn(ctx.host.display?.options?.find(([n]) => n === OFF_OPTION)?.[1] ?? "");
    const confined = () => offIn(ctx.host.display?.options?.find(([n]) => n === CONFINE_OPTION)?.[1] ?? "");
    const isOff = (m: Manifest, now = off()) => !m.fixed && now.has(m.name);
    const shown = (m: Manifest, now: Set<string>): SystemPersonality => ({
      name: m.name, title: m.title, version: m.version === "system" ? OSSYS_BASE_VERSION : m.version, kind: m.kind,
      on: !isOff(m, now), mayBeOff: !m.fixed, recognises: recognises(m),
    });

    /** The folders a personality's settings name now (`reach.settings`): whole absolute paths; anything else names none. (A confined program cannot change a setting.) */
    const named = (m: Manifest) => Object.entries(m.reach?.settings ?? {}).map(([key, how]): [string, boolean, string] => {
      const path = (ctx.host.display?.options?.find(([n]) => n === key)?.[1] ?? "").trim().replace(/\/+$/, "");
      return /^\/[^\0]+$/.test(path) && !path.split("/").some((c) => c === "." || c === "..") ? [path, how === "rw", key] : ["", false, key];
    });

    // A confined personality's reach as the kernel holds its programs to it: worked out once, its programs found by what they are.
    const reaches = new Map<string, Promise<SystemConfinement | null>>();
    const confinement = (m: Manifest) => reaches.get(m.name) ?? reaches.set(m.name, (async (): Promise<SystemConfinement | null> => {
      const r = m.reach ?? {};
      // (The personalities' settings: only its own, personalities.<name>.)
      const own = (rule: string) => rule.replace(/\|personalities\.$/, `|personalities.${m.name}.`);
      const interfaces = (r.interfaces ?? []).map((id): [string, string[]] => [id, [...CONFINABLE[id]!.map(own), ...(id === "ossys:desktop/wimp" && r.clipboard ? CLIPBOARD : []),
        ...(id === "ossys:net/local" ? (r.sockets ?? []).map((s) => s.includes("=") ? `${CONNECT_OUT}${s.slice(0, s.indexOf("="))}/=${s.slice(s.indexOf("=") + 1)}` : `${CONNECT_OUT}${s}/`) : [])]]);
      if (r.network) interfaces.push(NETWORK);
      const files = new Map<string, boolean>(Object.entries(r.files ?? {}).map(([path, how]) => [path, how === "rw"]));
      for (const path of [...DEVICES, ...(r.interfaces?.includes("ossys:audio/output") ? ["/dev/dsp"] : [])]) if (!files.has(path)) files.set(path, true);
      if (r.print && !files.has(PRINT)) files.set(PRINT, true);
      for (const path of r.network ? NETWORK_FILES : []) if (!files.has(path)) files.set(path, false);
      // The programs it may start are seen, read-only, where nothing else names them.
      for (const path of r.starts ?? []) if (![...files.keys()].some((f) => path === f || path.startsWith(`${f}/`))) files.set(path, false);
      const fs = await ctx.lookup("ossys:fs/fileswitch@0.3") as FsFileswitch;
      const root = await fs.rootAsync();
      if (!root.ok) { reaches.delete(m.name); return null; }
      try {
        // (A directory named in `starts`: every program directly in it, as the read-only image has them when this is worked out.)
        const inside = async (path: string): Promise<string[]> => {
          const dir = await root.value.openAtAsync(path.slice(1), FsOpenFlags.read | FsOpenFlags.directory, 0);
          if (!dir.ok) return [path];
          const list = await dir.value.readDirAsync();
          void dir.value.dropAsync().catch(() => {});
          return list.ok ? list.value.filter((e) => e.kind !== "directory").map((e) => `${path}/${e.name}`) : [];
        };
        const paths = (await Promise.all((r.starts ?? []).map(inside))).flat();
        const starts = (await Promise.all(paths.map((path) => root.value.statAtAsync(path.slice(1))))).flatMap((st): [bigint, bigint][] => (st.ok && st.value.kind === "regular" ? [[st.value.dev, st.value.ino]] : []));
        if (r["starts-made"] === true) starts.push([0n, 0n]);
        return { interfaces, files: [...files], starts, commands: r.commands ?? [] };
      } finally { void root.value.dropAsync().catch(() => {}); }
    })().catch((e: unknown) => { ctx.log(`personalities: ${m.name}'s reach: ${String(e)}`, 3); reaches.delete(m.name); return null; })).get(m.name)!;

    const api: SystemPersonalitiesImpl = {
      async list() { const now = off(); return (await manifests()).filter((m) => mine(m) && !m.always).map((m) => shown(m, now)); },
      async recognise(name, head) {
        const now = off();
        for (const m of await manifests()) {
          if (m.kind !== "confined" || !m.recognise!.some((r) => matches(r, name, head))) continue;
          // Off: what starts says so and fails, as a refused in-worker program does (the file's path comes after as $0).
          const no = !mine(m) ? notMember(m) : isOff(m, now) ? refusal(m) : null;
          return ok(no ? ["/bin/sh", "-c", `echo "$0: ${no}" >&2; exit 126`] : m.launch!);
        }
        return err("not-found");
      },
      async refused(name) {
        const m = (await manifests()).find((p) => p.name === name);
        // (An in-worker personality without a manifest is never refused: the kernel knows it, so it was built in.)
        return m && !mine(m) ? notMember(m) : m && isOff(m) ? refusal(m) : undefined;
      },
      async confinement(name) {
        // (Being held to it takes away and gives nothing: for one with program-for-all, anyone's.)
        const m = (await manifests()).find((p) => p.name === name && p.kind === "confined" && (mine(p) || p["program-for-all"]));
        // (Not chosen to be confined: its program runs as any other of the user's, ADR 0138. Whose it is was asked first.)
        if (m && !m.always && !confined().has(m.name)) return err("unconfined");
        const c = m ? await confinement(m) : null;
        // (A path the manifest names is as the manifest says, whatever a setting says of it.)
        const more = c ? named(m!).filter(([path]) => path && !c.files.some(([p]) => p === path)) : [];
        return c ? ok(more.length ? { ...c, files: [...c.files, ...more.map(([path, rw]): [string, boolean] => [path, rw])] } : c) : err("not-found");
      },
      lend(path, writable, caller: Caller) {
        const at = splitAbsolute(path);
        if (caller.confined || !at?.length) return err("not-found");
        // A token: the first confined process to look at it is lent the path, its tree with it (ADR 0136). The POSIX
        // personality looks at a preopen named "lent" before the program runs, so the program cannot do so first elsewhere.
        let claimed = false;
        return ok({
          stat(by?: Caller) {
            if (!claimed && by?.confined) { claimed = true; lend(by.confined, at, writable, by.id); }
            return err("noent");
          },
          drop() {},
        } as never);
      },
      async endTree(pid, caller: Caller) {
        const tree = treeOf(pid);
        if (caller.confined || !tree) return err("not-found");
        // (First what it was lent: whatever is missed below, or is quicker, reaches nothing of the user's from now on.)
        unlend(tree);
        const procs = await ctx.lookup("ossys:kernel/process@0.2") as KernelProcess, trees = treesOf(ctx.host);
        for (let round = 0; round < 50; round++) {
          const list = await procs.listAsync(), { pids } = trees.of({ kind: "module", confined: tree } as Caller, list);
          // (And its session's: one forked and left behind by its parent, which has walked no path yet.)
          const left = list.filter((p) => pids.has(p.pid) || p.pid === pid || p.session === pid);
          if (!left.length) break;
          for (const p of left) await procs.killAsync(p.pid, 9).catch(() => {});
          await new Promise((done) => setTimeout(done, 10));
        }
        return ok(undefined);
      },
      loans: (pid) => loansOf(pid).map(([path, writable]) => ({ path, writable })),
    };
    return {
      exports: { "ossys:system/personalities@0.4.0": api },
      async command(_name, tail, out) {
        const which = tail.trim();
        const now = off();
        const all = (await manifests()).filter(mine);
        if (!which) {
          if (!all.length) { await out.write(`No personalities are described (/${MANIFESTS}).\n`); return 0; }
          for (const m of all) {
            const p = shown(m, now);
            await out.write(`${p.name.padEnd(10)} ${p.version.padEnd(9)} ${(m.fixed ? "on (fixed)" : p.on ? "on" : "off").padEnd(11)} ${p.kind.padEnd(10)} ${p.title}: ${p.recognises}\n`);
          }
          return 0;
        }
        const m = all.find((p) => p.name === which);
        if (!m) { await out.write(`No personality '${which}'.\n`); return 1; }
        const p = shown(m, now);
        const lines = [`${p.title} (${p.name} ${p.version}, ${p.kind}): ${p.on ? "on" : "off"}${m.fixed ? ", cannot be turned off" : ""}`, `Recognises: ${p.recognises}`];
        if (m.kind === "confined") lines.push(`Started as: ${m.launch!.join(" ")} <file> [<arguments>]`);
        if (m.reach) {
          const r = m.reach;
          lines.push(m.always ? "Always confined, whatever is chosen: its programs are held to its reach:" : confined().has(m.name) ? "Confined (Configure ▸ System): its programs started from now on are held to its reach:"
            : "Not confined: its programs reach what yours do. Confined (Configure ▸ System), they would be held to its reach:",
            `  interfaces: ${(r.interfaces ?? []).join(", ") || "none"}`,
            `  files: ${Object.entries(r.files ?? {}).map(([path, how]) => `${path} (${how})`).join(", ") || "none"}; and ${DEVICES.join(", ")}`,
            ...named(m).map(([path, rw, key]) => `  the folder its setting ${key} names (${rw ? "rw" : "ro"}): ${path || "none now"}`),
            `  starts: ${(r.starts ?? []).join(", ") || "nothing"}`, `  commands: ${(r.commands ?? []).join(", ") || "none"}`,
            ...(r.sockets?.length ? [`  sockets of OSSys's programs in: ${r.sockets.join(", ")}`] : []),
            `  network: ${r.network ? "yes" : "no"}, clipboard: ${r.clipboard ? "yes" : "no"}, printing: ${r.print ? "yes" : "no"}`);
        }
        if (m.note) lines.push(m.note);
        await out.write(lines.join("\n") + "\n");
        return 0;
      },
    };
  },
} satisfies ModuleDefinition;

/** A small file's contents (a manifest: at most 64 KiB), or null. */
async function readSmall(root: FsDescriptor, path: string): Promise<Uint8Array | null> {
  const file = await root.openAtAsync(path, FsOpenFlags.read, 0);
  if (!file.ok) return null;
  const [st, bytes] = await Promise.all([file.value.statAsync(), file.value.readAsync(64 * 1024)]);
  void file.value.dropAsync().catch(() => {});
  return st.ok && bytes.ok && st.value.kind === "regular" && st.value.size === BigInt(bytes.value.length) ? bytes.value : null;
}
