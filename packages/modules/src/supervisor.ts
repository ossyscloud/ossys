// Supervisor: the "*" prompt. Reads lines from the console and runs them as *commands or as
// programs from /bin. OSSys always boots into it; it stays as the recovery console once it
// starts bash or the desktop at boot.
//
// The `supervisor` program asks for another prompt, on top of whatever is running (say, from
// bash, to load a module). `exit` leaves such a prompt and goes back to the program that asked.
// At the first prompt there is nothing to go back to, so `exit` starts the Supervisor afresh.
import { CallError, FsOpenFlags, type Caller, type FsDescriptor, type FsTerminalState, type KernelExitStatus } from "@ossys/abi";
import { OSSYS_VERSION, type ModuleDefinition } from "@ossys/kernel";
import { readFile, whyNot } from "./launch.ts";
import { PTS_INO } from "./pty.ts";

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** Splits a command line into words, honouring double quotes. */
export function words(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] ?? m[2]!);
  return out;
}

export default {
  manifest: {
    title: "Supervisor", version: "1.1.4", kind: "js", entry: "modules/supervisor", isolation: "kernel",
    exports: ["ossys:system/supervisor@1.1.0"],
    imports: ["ossys:io/console@0.1", "ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.2", "ossys:kernel/modules@0.2"],
    events: ["ossys:system/startup"],
    commands: [
      { name: "exit", syntax: "*exit", help: "Leaves a Supervisor prompt started by the supervisor program. At the first prompt, starts the Supervisor afresh." },
    ],
  },
  init(ctx, args) {
    let stopped = false;
    /**
     * For suspended sessions: the program the first prompt is running, with the terminal's settings
     * from before it; one a thaw has put back, whose end the prompt waits for; and how to stop the prompt's read.
     */
    let running: { pid: number; before: FsTerminalState } | null = null;
    let thawed: { before: FsTerminalState; ended: Promise<KernelExitStatus> } | null = null;
    let leaveRead: (() => void) | null = null;

    /**
     * One prompt. The first (`nested` false) runs /etc/boot and never ends; one started by the
     * `supervisor` program ends at `exit`, at end of input, or when its caller is killed.
     */
    async function run(nested: boolean, caller?: Caller, terminal?: FsDescriptor): Promise<void> {
      const con = await ctx.lookup("ossys:io/console@0.1");
      const fs = await ctx.lookup("ossys:fs/fileswitch@0.3");
      const procs = await ctx.lookup("ossys:kernel/process@0.2");
      const modules = await ctx.lookup("ossys:kernel/modules@0.2");
      // The first prompt is on the system console. One asked for by the `supervisor` program
      // is on the terminal that program was run in (a Terminal window, say).
      const openTerminal = async (): Promise<FsDescriptor> => {
        if (!terminal) return con.openAsync();
        const own = await terminal.openAtAsync(".", FsOpenFlags.read | FsOpenFlags.write, 0);
        if (!own.ok) throw new Error(`the terminal could not be opened (${own.error})`);
        return own.value;
      };
      let tty = await openTerminal();
      const say = async (s: string) => { await tty.writeAsync(utf8.encode(s)); };
      // Commands typed here run with the Supervisor's trust (rmload, grant, svload).
      // A pseudo-terminal's input is whatever program holds its master, so it gets no prompt.
      const st = nested ? await tty.statAsync() : null;
      // (By its device number, 136:N: since the desktop's windows became /dev/ttyN, an inode no longer tells them apart.)
      const rdev = nested ? await tty.deviceNumberAsync() : null;
      if (st?.ok && (rdev?.ok ? rdev.value >> 32n === 136n : st.value.ino >= PTS_INO && st.value.ino < 0x2000n)) {
        await say("supervisor: not on a pseudo-terminal, whose input a program can write: use a Terminal window or the console\n");
        await tty.dropAsync();
        return;
      }
      // If the calling program is killed its prompt goes with it: closing the terminal gives up
      // the read in progress, so that it does not take the next line typed.
      let gone = false;
      const forget = caller?.onInterrupt(() => { gone = true; void tty.dropAsync(); });

      const title = () => say(`OSSys v${OSSYS_VERSION} supervisor\n\n`);
      await title();

      /** Runs one line: a *command if a module has it, otherwise a program. Returns true if it was a *command. */
      const execute = async (line: string): Promise<boolean | void> => {
        const asCommand = await modules.runCommandAsync(line, tty);
        if (asCommand.ok) return true;
        if (asCommand.error !== "not-found") { await say(`Command failed (${asCommand.error})\n`); return; }

        const argv = words(line);
        const name = argv[0]!;
        // A name with a slash is a path (relative to the selected directory); otherwise look in /bin.
        const selected = (await fs.getDirAsync()).replace(/^\/+/, "");
        const path = name.startsWith("/") ? name : name.includes("/") ? `/${selected}/${name}` : `/bin/${name}`;
        const stdio = [await openTerminal(), await openTerminal(), await openTerminal()];
        // The kernel reads the program and follows a script's "#!" line (process.start).
        // The program's environment is the system variables, plus where it starts. (WASI has no
        // current directory: a WASI program's relative paths start at /, whatever *dir has selected.)
        const child = await procs.startAsync(path, argv, undefined, `/${selected}`, stdio, [], 0);
        if (!child.ok) {
          const why = await whyNot(fs, path);
          await say(why?.unreadable ? `Could not read '${name}' (${why.unreadable})\n`
            : child.error === "not-found" && why?.needs !== undefined ? `'${name}' needs '${why.needs}', which was not found\n`
            : child.error === "not-found" ? `File '${name}' not found\n`
            : child.error === "unsupported" || child.error === "invalid" ? `'${name}' is not a program OSSys can run\n` : `Could not start '${name}' (${child.error})\n`);
          return;
        }
        // The program owns the keyboard while it runs: Ctrl-C and Ctrl-Z go to its process group.
        const before = await tty.getTerminalAsync();
        const pid = await child.value.pidAsync();
        if (before.ok) await tty.setTerminalAsync({ ...before.value, foreground: pid });
        if (!nested && before.ok) running = { pid, before: before.value };
        const status = await child.value.waitAsync();
        running = null;
        // Take the keyboard back, and put the terminal back in line mode whatever the program left.
        const after = await tty.getTerminalAsync();
        if (after.ok && before.ok) await tty.setTerminalAsync({ ...before.value, rows: after.value.rows, cols: after.value.cols });
        await child.value.dropAsync();
        if (status.signal !== 0) await say(`Terminated by signal ${status.signal}\n`);
        else if (status.code !== 0) await say(`Return code ${status.code}\n`);
      };

      // OSSys always boots into the Supervisor, which then starts what /etc/boot names (the
      // shell, later the desktop). If that cannot start, or when it exits, the user is left
      // here at the * prompt. "safe" as the module's argument skips it; "boot=<program>" runs
      // that instead of what /etc/boot says.
      const options = args.split(/\s+/);
      // Modules that would not load at boot: say so, since whatever needed them will not work.
      const failed = nested ? [] : options.filter((o) => o.startsWith("failed=")).map((o) => o.slice(7).split(":"));
      for (const [name, error] of failed) await say(`Module '${name}' could not be loaded (${error}).\n`);
      if (failed.length > 0) await say("Some of OSSys is missing. This prompt and anything in /bin that loaded can still be used.\n\n");
      if (!nested && !options.includes("safe")) {
        const root = await fs.rootAsync();
        const boot = root.ok ? await readFile(root.value, "etc/boot") : null;
        if (root.ok) await root.value.dropAsync();
        const command = options.find((o) => o.startsWith("boot="))?.slice(5)
          ?? (boot ? text.decode(boot).split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) : undefined);
        if (command) {
          // The shell starts in the home directory.
          await fs.setDirAsync("/home");
          // A program (the shell) has now ended; a *command (desktop) has only started something.
          if (!(await execute(command))) await say("\nBack in the supervisor. Type the name of a program to run it, or help.\n");
        }
      }

      while (!stopped && !gone) {
        await say("*");
        if (!nested) leaveRead = () => void tty.dropAsync();
        const input = await tty.readAsync(4096);
        leaveRead = null;
        if (!nested && thawed) {
          // A program this prompt was running, put back by a thaw: it has the keyboard until it ends.
          const { before, ended } = thawed;
          thawed = null;
          tty = await openTerminal();
          const status = await ended;
          const after = await tty.getTerminalAsync();
          if (after.ok) await tty.setTerminalAsync({ ...before, rows: after.value.rows, cols: after.value.cols });
          if (status.signal !== 0) await say(`Terminated by signal ${status.signal}\n`);
          else if (status.code !== 0) await say(`Return code ${status.code}\n`);
          continue;
        }
        if (stopped || gone || !input.ok) break;
        const line = text.decode(input.value).trim().replace(/^\*+\s*/, "");
        const end = input.value.length === 0;
        if (line === "" && !(end && nested)) { if (end) await say("\n"); continue; }
        if (end || /^exit$/i.test(line)) {
          if (end) await say("\n");
          if (nested) break;
          // Nothing to go back to: start again as a plain Supervisor, without /etc/boot.
          await fs.setDirAsync("/");
          await say("\n");
          await title();
          continue;
        }
        await execute(line);
      }
      forget?.();
      if (!gone) await tty.dropAsync();
    }

    return {
      exports: {
        "ossys:system/supervisor@1.1.0": {
          async run(terminal, caller: Caller) {
            await run(true, caller, terminal as FsDescriptor);
            return 0;
          },
        },
      },
      async command(_name, _tail, out) {
        // The prompt acts on `exit` itself; this is reached only from somewhere else.
        await out.write("exit only works at a Supervisor prompt\n");
        return 1;
      },
      event(topic) {
        if (topic === "ossys:system/startup") {
          run(false).catch((e) => {
            if (!stopped) ctx.log(`stopped: ${e instanceof CallError ? e.message : String(e)}`);
          });
        }
      },
      final() { stopped = true; },
      checkpoint: () => ({
        save: (pids) => (running && pids.has(running.pid) ? running : null),
        restore(data, hooks, pids) {
          const { pid, before } = data as { pid: number; before: FsTerminalState };
          if (!pids.has(pid)) return;
          thawed = { before, ended: hooks.ended(pid) };
          leaveRead?.();
        },
      }),
    };
  },
} satisfies ModuleDefinition;
