// Env: the system variables (HOME, PATH, ...), as RISC OS had *Set and *Show. A program
// started by the Supervisor gets a copy as its environment. In a worker of its own:
// it is asked once for each program started without an environment of its own, and needs nothing of the host.
import type { ModuleDefinition } from "@ossys/kernel";

const DEFAULTS: [string, string][] = [
  // The X server on the desktop (xstart) is display :0.
  ["DISPLAY", ":0"],
  ["ENV", "/etc/shrc"],
  ["HOME", "/home"],
  // There is no more: programs that page their output (pydoc, git when core.pager is unset) use less.
  ["PAGER", "less"],
  // And npm's global programs (`npm install -g`: the prefix is ~/.npm-global, toolchains/ports/npm).
  ["PATH", "/bin:/usr/bin:/home/.npm-global/bin"],
  // Debian's prompt, user@host:dir$, in bold green and blue; \[ \] mark the escapes as taking no width.
  ["PS1", "\\[\\e[01;32m\\]\\u@\\h\\[\\e[00m\\]:\\[\\e[01;34m\\]\\w\\[\\e[00m\\]\\$ "],
  ["TERM", "xterm-256color"],
  ["USER", "user"],
];
/** Linux's programs (ossys-linux's root), on PATH after every native directory, OSSys's own winning a clash (its `cc` is the compiler), for the members of the group linux, whose directory it is. */
const LINUX_PATH = "/usr/systems/linux/usr/bin";

export default {
  manifest: {
    title: "Env", version: "1.1.8", kind: "js", entry: "modules/env", isolation: "worker",
    exports: ["ossys:system/env@1.1.0"], imports: [],
    commands: [
      { name: "set", syntax: "*set <name> <value>", help: "Sets a system variable." },
      { name: "unset", syntax: "*unset <name>", help: "Removes a system variable." },
      { name: "show", syntax: "*show [<name>]", help: "Shows one system variable, or all of them." },
    ],
  },
  init(_ctx, args = "") {
    const vars = new Map(DEFAULTS);
    // Who is using OSSys: `user=<name>:<uid>:<gid>` in the boot arguments; `user` without.
    const name = /(?:^|\s)user=([a-z][a-z0-9_-]{0,31}):/.exec(args)?.[1];
    if (name) vars.set("USER", name);
    // And their groups (`groups=<name>.<gid>+...`): a member of linux finds Linux's programs by name, OSSys's winning a clash.
    if (/(?:^|\s)groups=(?:\S*\+)?linux\.\d/.test(args)) vars.set("PATH", `${vars.get("PATH")}:${LINUX_PATH}`);
    const all = (): [string, string][] => [...vars].sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      exports: {
        "ossys:system/env@1.1.0": {
          get: (name) => vars.get(name),
          set: (name, value) => { if (name && !name.includes("=")) vars.set(name, value); },
          unset: (name) => { vars.delete(name); },
          all,
        },
      },
      async command(name, tail, out) {
        const [key = "", ...rest] = tail.split(/\s+/);
        if (name === "show") {
          const shown = key ? all().filter(([k]) => k === key) : all();
          if (key && shown.length === 0) { await out.write(`Variable '${key}' not found\n`); return 1; }
          for (const [k, v] of shown) await out.write(`${k} : ${v}\n`);
          return 0;
        }
        if (!key || key.includes("=") || (name === "set" && rest.length === 0)) {
          await out.write(name === "set" ? "Syntax: *set <name> <value>\n" : "Syntax: *unset <name>\n");
          return 1;
        }
        if (name === "set") vars.set(key, tail.slice(key.length).trim());
        else vars.delete(key);
        return 0;
      },
    };
  },
} satisfies ModuleDefinition;
