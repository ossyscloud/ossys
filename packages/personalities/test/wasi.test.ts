// Runs the real WASI programs through the whole stack in Node: the kernel on this thread,
// each process in a worker thread making blocking calls over its shared-memory ring.
import { existsSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const programs = new URL("../../../.cache/programs/", import.meta.url);
if (!existsSync(new URL("hello.wasm", programs))) {
  throw new Error("The test programs are not built. Run: pnpm image");
}

let host: Stack["host"];
let kernel: Stack["kernel"];
let root: Stack["root"];
let run: Stack["run"];

beforeEach(async () => {
  // Each program is installed twice: the WASI build, and the POSIX build under /bin/posix.
  const names = ["hello", "cat", "write", "posix/hello", "posix/cat", "posix/write", "posix/fstest", "posix/proctest", "posix/jmptest", "posix/sigtest", "posix/sigjmptest", "posix/spintest", "posix/sweeptest"];
  ({ host, kernel, root, run } = await bootStack({
    ...Object.fromEntries(names.map((n) => [`bin/${n}`, new URL(`${n}.wasm`, programs)])),
    "bin/supervisor": new URL("system/supervisor.wasm", programs),
  }));
});

describe("WASI programs on the kernel", () => {
  it("runs hello", async () => {
    expect(await run("hello")).toBe("Hello from OSSys!\n");
    expect(await run('hello one "two words"')).toBe("Hello from OSSys!\n  arg 1: one\n  arg 2: two words\n");
    expect(kernel.processes()).toEqual([]);
  });

  it("writes a file with one program and cats it with another", async () => {
    expect(await run("write /tmp.txt first second")).toBe("");
    expect(await run("/bin/cat /tmp.txt")).toBe("first\nsecond\n");
    expect(await root.statAtAsync("tmp.txt")).toMatchObject({ value: { kind: "regular", size: 13n } });
    expect(await run("/bin/cat tmp.txt /bin/../tmp.txt")).toBe("first\nsecond\nfirst\nsecond\n");
  });

  it("cats a file larger than one read, byte for byte", async () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i} of a file that is bigger than any single buffer`).join("\n") + "\n";
    const f = await root.openAtAsync("big.txt", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (!f.ok) throw new Error("open failed");
    await f.value.writeAsync(new TextEncoder().encode(big));
    expect(await run("/bin/cat big.txt")).toBe(big);
  });

  it("comes back to the prompt after output that does not end its line", async () => {
    // (FFmpeg's coloured messages end "\n\x1b[0m": a program that quits with one last left the stack waiting for "\n*".)
    const f = await root.openAtAsync("colour.txt", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (!f.ok) throw new Error("open failed");
    await f.value.writeAsync(new TextEncoder().encode("\x1b[38;5;226mdamaged packet\n\x1b[0m"));
    await f.value.dropAsync();
    expect(await run("/bin/cat colour.txt", 3000)).toBe("\x1b[38;5;226mdamaged packet\n\x1b[0m");
    expect(await run("hello")).toBe("Hello from OSSys!\n");
  });

  it("reports errors and return codes", async () => {
    expect(await run("/bin/cat nope.txt")).toBe("cat: nope.txt: No such file or directory\nReturn code 1\n");
    expect(await run("/bin/cat /bin")).toMatch(/^cat: \/bin: .*\nReturn code 1\n$/);
    expect(await run("write")).toBe("Syntax: write <file> <text...>\nReturn code 2\n");
    expect(await run("nosuchprogram")).toBe("File 'nosuchprogram' not found\n");
    await run("write /junk not a program");
    expect(await run("/junk")).toBe("'/junk' is not a program OSSys can run\n");
  });

  it("cats standard input until end of file", async () => {
    const before = host.output().length;
    host.type("/bin/cat\r");
    host.type("typed line\r");
    await host.waitFor("typed line\ntyped line\n");
    expect(kernel.processes()).toHaveLength(1);
    host.type("\x04");
    await host.waitFor("typed line\ntyped line\n*");
    expect(host.output().slice(before)).toBe("/bin/cat\ntyped line\ntyped line\n*");
    expect(kernel.processes()).toEqual([]);
  });

  it("lists modules and loads and kills one at run time, between programs", async () => {
    expect(await run("*modules")).toMatch(/1 Kernel[^\n]*\n\s+2 FileSwitch[^\n]*\n\s+3 MemFS[^\n]*\n\s+4 Console[^\n]*\n\s+5 DevFS[^\n]*\n\s+6 Env[^\n]*\n\s+7 Sync[^\n]*\n\s+8 Personalities[^\n]*\n\s+9 Net[^\n]*\n\s+10 Installer[^\n]*\n\s+11 Supervisor/);
    expect(await run("rmkill DevFS")).toBe("");
    expect(await run("type /dev/null")).toBe("'/dev/null' not found\n");
    expect(await run("*modules")).toMatch(/DevFS +0\.\d+\.\d+ +Unplugged/);
    expect(await run("rmload devfs")).toBe("");
    expect(await run("*modules")).toMatch(/11 DevFS/);
    expect(await run("type /dev/null")).toBe("");
    expect(await run("hello")).toBe("Hello from OSSys!\n");
  });
});

describe("POSIX programs on the kernel (our musl port)", () => {
  it("runs hello with arguments", async () => {
    expect(await run('/bin/posix/hello one "two words"')).toBe("Hello from OSSys!\n  arg 1: one\n  arg 2: two words\n");
    expect(kernel.processes()).toEqual([]);
  });

  it("writes and cats files, and reports errors with errno text", async () => {
    expect(await run("/bin/posix/write /tmp.txt first second")).toBe("");
    expect(await run("/bin/posix/cat /tmp.txt /tmp.txt")).toBe("first\nsecond\nfirst\nsecond\n");
    // A WASI program reads what a POSIX program wrote.
    expect(await run("/bin/cat /tmp.txt")).toBe("first\nsecond\n");
    expect(await run("/bin/posix/cat nope.txt")).toBe("cat: nope.txt: No such file or directory\nReturn code 1\n");
    expect(await run("/bin/posix/cat /bin")).toBe("cat: /bin: Is a directory\nReturn code 1\n");
  });

  it("starts in the selected directory", async () => {
    expect(await run("cdir /work")).toBe("");
    expect(await run("dir /work")).toBe("");
    expect(await run("/bin/posix/write here.txt relative")).toBe("");
    expect(await run("type /work/here.txt")).toBe("relative\n");
    expect(await run("/bin/posix/cat here.txt ../work/here.txt")).toBe("relative\nrelative\n");
  });

  it("cats standard input until end of file", async () => {
    const before = host.output().length;
    host.type("/bin/posix/cat\r");
    host.type("typed line\r");
    await host.waitFor("typed line\ntyped line\n");
    host.type("\x04");
    await host.waitFor("typed line\ntyped line\n*");
    expect(host.output().slice(before)).toBe("/bin/posix/cat\ntyped line\ntyped line\n*");
  });

  it("passes the file system call test", async () => {
    expect(await run("cdir /scratch")).toBe("");
    const out = await run("/bin/posix/fstest /scratch");
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["fstest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(25);
  });
});

describe("POSIX processes: fork, exec, wait and pipes", () => {
  it("passes the process test", async () => {
    const out = await run("/bin/posix/proctest /bin/posix/hello", 28_000);
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["proctest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(15);
    expect(kernel.processes()).toEqual([]);
  }, 30_000);

  it("can exec a WASI program from a POSIX one", async () => {
    const out = await run("/bin/posix/proctest /bin/hello", 28_000);
    expect(out).toContain("ok   exec'd program wrote through the inherited pipe");
    expect(out).toContain("proctest: all passed");
  }, 30_000);
});

describe("POSIX conformance fixes (the personality sweep)", () => {
  it("passes the sweep test", async () => {
    expect(await run("cdir /sweep")).toBe("");
    const out = await run("/bin/posix/sweeptest /sweep", 60_000);
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["sweeptest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(70);
    expect(kernel.processes()).toEqual([]);
  }, 70_000);
});

describe("POSIX setjmp and longjmp", () => {
  it("passes the jump test", async () => {
    const out = await run("/bin/posix/jmptest");
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["jmptest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(10);
  }, 30_000);
});

describe("POSIX signals", () => {
  it("passes the signal test", async () => {
    const out = await run("/bin/posix/sigtest");
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["sigtest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(12);
    expect(kernel.processes()).toEqual([]);
  }, 30_000);

  it("a handler may leave by longjmp or siglongjmp", async () => {
    const out = await run("/bin/posix/sigjmptest");
    expect(out.split("\n").filter((l) => !l.startsWith("ok "))).toEqual(["sigjmptest: all passed", ""]);
    expect(kernel.processes()).toEqual([]);
  }, 30_000);

  it("a signal reaches a program that computes without calling the system", async () => {
    expect(await run("/bin/posix/spintest")).toBe("spintest: the spinning child heard the signal\n");
    expect(kernel.processes()).toEqual([]);
  }, 30_000);

  it("Ctrl-C ends the foreground program, and the Supervisor carries on", async () => {
    const before = host.output().length;
    host.type("/bin/posix/cat\r");
    host.type("some input\r");
    await host.waitFor("some input\nsome input\n");
    host.type("\x03");
    await host.waitFor("^C\nTerminated by signal 2\n*");
    expect(host.output().slice(before)).toBe("/bin/posix/cat\nsome input\nsome input\n^C\nTerminated by signal 2\n*");
    expect(kernel.processes()).toEqual([]);
    // The keyboard is the Supervisor's again.
    expect(await run("/bin/posix/hello")).toBe("Hello from OSSys!\n");
    // Ctrl-Z does not stop a program run from the Supervisor: nothing could continue it.
    const at = host.output().length;
    host.type("/bin/posix/cat\r");
    host.type("one\r");
    await host.waitFor("one\none\n");
    host.type("\x1a");
    host.type("two\r");
    await host.waitFor("two\ntwo\n");
    host.type("\x04");
    await host.waitFor("two\ntwo\n*");
    expect(host.output().slice(at)).toBe("/bin/posix/cat\none\none\n^Z\ntwo\ntwo\n*");
    // A WASI program is ended the same way.
    host.type("/bin/cat\r");
    host.type("\x03");
    await host.waitFor("Terminated by signal 2\n*");
  }, 30_000);
});

describe("the supervisor program", () => {
  it("runs a Supervisor prompt on top of the first, and exit returns from it", async () => {
    expect(await run("supervisor")).toBe("OSSys v1.5.2 supervisor\n\n");
    expect(kernel.processes()).toHaveLength(1);
    // The inner prompt does what the outer one does: *commands and programs.
    expect(await run("rmkill DevFS")).toBe("");
    expect(await run("*modules")).toMatch(/DevFS +0\.\d+\.\d+ +Unplugged/);
    expect(await run("rmload devfs")).toBe("");
    expect(await run("/bin/posix/hello")).toBe("Hello from OSSys!\n");
    // Ctrl-C at the inner prompt does not end it; in a program run from it, it ends the program.
    host.type("\x03");
    host.type("/bin/posix/cat\r");
    host.type("line\r");
    await host.waitFor("line\nline\n");
    host.type("\x03");
    await host.waitFor("Terminated by signal 2\n*");
    expect(kernel.processes()).toHaveLength(1);
    // Prompts nest, and each exit leaves one.
    expect(await run("supervisor")).toBe("OSSys v1.5.2 supervisor\n\n");
    expect(kernel.processes()).toHaveLength(2);
    expect(await run("exit")).toBe("");
    expect(kernel.processes()).toHaveLength(1);
    expect(await run("exit")).toBe("");
    expect(kernel.processes()).toEqual([]);
    expect(await run("hello")).toBe("Hello from OSSys!\n");
  }, 30_000);

  it("ends with its prompt when killed, and end of input leaves it too", async () => {
    await run("supervisor");
    const [inner] = kernel.processes();
    kernel.signal(inner!.pid, 9);
    await host.waitFor("Terminated by signal 9\n*");
    expect(await run("hello")).toBe("Hello from OSSys!\n");
    await run("supervisor");
    const before = host.output().length;
    host.type("\x04");
    await expect.poll(() => host.output().slice(before)).toBe("\n*");
    expect(kernel.processes()).toEqual([]);
  }, 30_000);

  it("exit at the first prompt starts the Supervisor afresh", async () => {
    expect(await run("cdir /work")).toBe("");
    expect(await run("dir /work")).toBe("");
    expect(await run("exit")).toBe("\nOSSys v1.5.2 supervisor\n\n");
    expect(await run("help commands")).toMatch(/Supervisor[^]*exit/);
    expect(await run("/bin/posix/write here.txt x")).toBe("");
    expect(await run("type /here.txt")).toBe("x\n");
  });
});
