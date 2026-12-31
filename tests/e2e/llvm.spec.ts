import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { COMMAND, plan } from "../../packages/personalities/src/stops.ts";
import { Session } from "../../packages/personalities/test/stops-session.ts";

// The compiler inside OSSys (toolchains/ports/llvm): clang, lld and flang in the image, run in the
// browser. clang compiles and links C and C++ (the driver starts wasm-ld by posix_spawn) and the
// programs run; flang does the same for Fortran. Each figure is printed for the record: the first
// start of a session (the 60 MB program fetched, or read from the browser's storage, and compiled),
// a warm compile, and the compiler's own memory (sampled from /proc).
//
// Slow (the first test of each browser downloads about 200 MB from the dev server), so it runs only
// in the full check (OSSYS_FULL=1), and only when the image has the compiler.

const FULL = !!process.env.OSSYS_FULL;
const consoleText = (page: Page) => page.locator("#console-text");
const PROMPT = "user@ossys:~$ ";

async function boot(page: Page) {
  await page.goto("/?shell");
  await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
  await expect(consoleText(page)).toHaveText(/user@ossys:~\$ $/, { timeout: 20_000 });
  await page.locator("#console").click();
}

/** Types a command at the bash prompt and returns what it printed before the next prompt (`PROMPT`: another program's, which the command starts or is typed to). */
async function sh(page: Page, line: string, timeout = 120_000, prompt = PROMPT): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith(prompt)).toBe(true);
  }).toPass({ timeout });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -prompt.length);
}

/** Writes a file into the filing system (base64, in pieces: a terminal line has a limit). */
async function put(page: Page, path: string, content: string) {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  await sh(page, `: > ${path}.b64`);
  for (let i = 0; i < b64.length; i += 3000) await sh(page, `printf %s '${b64.slice(i, i + 3000)}' >> ${path}.b64`);
  expect(await sh(page, `base64 -d ${path}.b64 > ${path} && rm ${path}.b64 && echo ok`)).toBe("ok\n");
}

/** Runs a command under bash's `time` and returns its output and the seconds it took. */
async function timed(page: Page, line: string): Promise<{ out: string; s: number }> {
  const out = await sh(page, `TIMEFORMAT=@%R; time ${line}`);
  const m = /@([\d.]+)\n$/.exec(out);
  expect(m, out).not.toBeNull();
  return { out: out.slice(0, m!.index), s: Number(m![1]) };
}

/**
 * Runs a command in the background and samples the memory of every process (/proc/<pid>/status: the
 * WebAssembly memory each holds) every tenth of a second until it ends; returns the most any one
 * held, in MB. (The driver may start the compiler proper as a process of its own, and the linker.)
 */
async function peak(page: Page, line: string): Promise<number> {
  const out = await sh(page, `${line} & p=$!; m=0; while kill -0 $p 2>/dev/null; do for f in /proc/[0-9]*/status; do while read -r k v u; do [ "$k" = VmRSS: ] && [ "$v" -gt $m ] && m=$v; done < $f; done 2>/dev/null; sleep 0.1; done; wait $p; echo "peak $((m / 1024))"`);
  const m = /peak (\d+)\n$/.exec(out);
  expect(m, out).not.toBeNull();
  return Number(m![1]);
}

const HELLO_C = String.raw`printf '#include <stdio.h>\nint main(int argc, char **argv) { printf("hello from C, %%d\\n", argc); return 0; }\n' > hello.c`;
const HELLO_CPP = String.raw`printf '#include <iostream>\n#include <vector>\n#include <numeric>\nint main() { std::vector<int> v(10); std::iota(v.begin(), v.end(), 1); std::cout << "hello from C++, " << std::accumulate(v.begin(), v.end(), 0) << std::endl; }\n' > hello.cpp`;
const HELLO_F90 = String.raw`printf 'program hello\n  integer :: i\n  print "(a, i0)", "hello from Fortran, ", sum([(i, i = 1, 10)])\nend program\n' > hello.f90`;

test.describe("the compiler in the browser", () => {
  test.skip(!FULL, "slow: run with OSSYS_FULL=1 (pnpm check:full)");

  test("clang builds C and C++ that run; flang Fortran; and the figures", async ({ page }, info) => {
    test.setTimeout(900_000);
    await boot(page);
    test.skip((await sh(page, "test -x /usr/bin/llvm && echo yes")) !== "yes\n", "the image has no compiler (toolchains/ports/llvm/package.sh found no build)");
    const fig: string[] = [];
    const first = await timed(page, "clang --version");
    expect(first.out).toMatch(/^clang version 23\.1\.0/);
    fig.push(`clang --version: first start ${first.s} s (fetch and compile)`, `then ${(await timed(page, "clang --version")).s} s`);

    await sh(page, HELLO_C);
    const c1 = await timed(page, "clang -O2 hello.c -o hello");
    expect(c1.out).toBe("");
    const c2 = await timed(page, "clang -O2 hello.c -o hello");
    fig.push(`clang -O2 hello.c -o hello: ${c1.s} s, warm ${c2.s} s`);
    expect(await sh(page, "./hello a b")).toBe("hello from C, 3\n");
    // The binary tools are the same program under other names.
    // (On WebAssembly a main with arguments is __main_argc_argv.)
    expect(await sh(page, "clang -c hello.c && llvm-nm hello.o && llvm-ar rc libh.a hello.o && llvm-ar t libh.a")).toMatch(/^[^]* T __main_argc_argv\n[^]* U printf\nhello\.o\n$/);

    await sh(page, HELLO_CPP);
    const cpp = await timed(page, "clang++ -O2 hello.cpp -o hellocpp");
    expect(cpp.out).toBe("");
    expect(await sh(page, "./hellocpp")).toBe("hello from C++, 55\n");
    fig.push(`clang++ -O2 hello.cpp: ${cpp.s} s, again ${(await timed(page, "clang++ -O2 hello.cpp -o hellocpp")).s} s`);
    fig.push(`clang++'s memory at most (the largest process, sampled): ${await peak(page, "clang++ -O2 hello.cpp -o hellocpp2")} MB`);

    if ((await sh(page, "test -x /usr/bin/flang && echo yes")) === "yes\n") {
      await sh(page, HELLO_F90);
      const f1 = await timed(page, "flang -O2 hello.f90 -o hellof");
      expect(f1.out).toBe("");
      const f2 = await timed(page, "flang -O2 hello.f90 -o hellof");
      fig.push(`flang -O2 hello.f90 (first start, then warm): ${f1.s} s, ${f2.s} s`);
      expect(await sh(page, "./hellof")).toBe("hello from Fortran, 55\n");
    }

    // A later session: the programs are in the browser's storage, so a start is a read and a compile.
    await page.reload();
    await expect(page.locator("body")).toHaveAttribute("data-boot", "ok", { timeout: 30_000 });
    await expect(consoleText(page)).toHaveText(/user@ossys:~\$ $/, { timeout: 20_000 });
    await page.locator("#console").click();
    fig.push(`clang --version in a new session (kept): ${(await timed(page, "clang --version")).s} s`);
    console.log(`${info.project.name}:\n  ${fig.join("\n  ")}`);
  });

  // -pthread (the threaded C library and libc++, chosen by the linker clang runs, ossys-ld) and C++ exceptions
  // (-fexceptions -fwasm-exceptions); then MLIR: a function lowered by mlir-opt, translated by mlir-translate,
  // compiled by clang with a C main.
  test("flang -foffload=webgpu: marked loops on the graphics card and on the processor, the same bit for bit; what cannot go there is refused", async ({ browserName, playwright, baseURL }, info) => {
    test.skip(browserName !== "chromium", "Playwright's Firefox has no graphics card here, and no flag for one in software");
    test.setTimeout(400_000);
    const browser = await playwright.chromium.launch({ channel: "chromium", args: ["--use-webgpu-adapter=swiftshader", "--enable-features=Vulkan", "--use-vulkan=swiftshader", "--enable-unsafe-webgpu"] });
    try {
      const page = await (await browser.newContext({ baseURL: baseURL!, storageState: info.project.use.storageState! })).newPage();
      await boot(page);
      test.skip(!(await page.evaluate(async () => !!(await (navigator as Partial<Navigator>).gpu?.requestAdapter()))), "this Chromium has no WebGPU adapter even in software");
      test.skip((await sh(page, "test -x /usr/libexec/flang-offload && echo yes")) !== "yes\n", "the image has no flang");
      for (const f of ["offload.f90", "offload-refused.f90"]) await put(page, f, readFileSync(new URL(`../../toolchains/ports/llvm/test/${f}`, import.meta.url), "utf8"));
      const refused = await sh(page, "flang -fopenmp -foffload=webgpu -c offload-refused.f90 2>&1; ls offload-refused.o");
      expect(refused).toMatch(/offload-refused\.f90:7: error: .* an atomic update of a 64-bit number/);
      expect(refused).toMatch(/offload-refused\.f90:12: error: .* s is set in the loop, but all its iterations share it/);
      expect(refused).toMatch(/offload-refused\.f90:17: error: .* a call of other/);
      expect(refused).toContain("No such file");
      for (const how of ["-fopenmp", "-fopenacc"]) expect(await sh(page, `flang -O2 -cpp ${how} -foffload=webgpu offload.f90 -o offload${how} 2>&1`)).toBe("");
      // The tick is off as shipped: the processor, saying so.
      const alone = await sh(page, "./offload-fopenmp 2>&1");
      expect(alone).toMatch(/^offload: the marked loops run on the processor: programs may not use the graphics card/);
      await sh(page, `python -c "from ossys import wimp; wimp.set_option('compute.graphics-card', 'on')"; export OSSYS_WEBGPU_SOFTWARE=1`);
      for (const how of ["-fopenmp", "-fopenacc"]) {
        const said = await sh(page, `OSSYS_OFFLOAD=compare ./offload${how} 2>&1`);
        expect(said).toMatch(/: r is the same on both, bit for bit \(50688 numbers\)/);
        expect(said).toMatch(/: the reduction is the same on both/);
      }
      const card = await sh(page, "OSSYS_OFFLOAD=card,info ./offload-fopenmp 2>&1");
      expect(card).toMatch(/on the graphics card \(.*imitated in software\), once/);
      const done = (t: string) => /done.*/.exec(t)?.[0];
      expect(done(card)).toBe(done(alone));
    } finally { await browser.close(); }
  });

  test("clang -pthread builds programs with threads; exceptions; mlir-opt and mlir-translate", async ({ page }, info) => {
    test.setTimeout(900_000);
    await boot(page);
    const have = await sh(page, "test -x /usr/libexec/ossys-ld && echo yes");
    test.skip(have !== "yes\n", `the image has no compiler, or one without ossys-ld (${JSON.stringify(have)})`);
    const fig: string[] = [];
    await sh(page, String.raw`printf '#include <pthread.h>\n#include <stdio.h>\nstatic int n; static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;\nstatic void *w(void *a) { for (int i = 0; i < 1000; i++) { pthread_mutex_lock(&m); n++; pthread_mutex_unlock(&m); } return a; }\nint main(void) { pthread_t t[3]; for (int i = 0; i < 3; i++) pthread_create(&t[i], 0, w, 0); for (int i = 0; i < 3; i++) pthread_join(t[i], 0); printf("threads: %%d\\n", n); return 0; }\n' > th.c`);
    const th = await timed(page, "clang -O2 -pthread th.c -o th");
    expect(th.out).toBe("");
    expect(await sh(page, "./th")).toBe("threads: 3000\n");
    fig.push(`clang -O2 -pthread th.c: ${th.s} s`);
    await sh(page, String.raw`printf '#include <future>\n#include <iostream>\n#include <stdexcept>\nint main() { auto f = std::async(std::launch::async, [] { throw std::runtime_error("from a thread"); return 1; }); try { (void)f.get(); } catch (const std::exception &e) { std::cout << "caught: " << e.what() << std::endl; } }\n' > thx.cpp`);
    const thx = await timed(page, "clang++ -O2 -pthread -fexceptions -fwasm-exceptions thx.cpp -o thx");
    expect(thx.out).toBe("");
    expect(await sh(page, "./thx")).toBe("caught: from a thread\n");
    fig.push(`clang++ -O2 -pthread -fexceptions -fwasm-exceptions thx.cpp: ${thx.s} s`);

    // OpenMP (toolchains/ports/openmp: libomp, which ossys-ld links, with threads, for -fopenmp alone): a parallel
    // loop with a reduction, on one thread and on four; the first region's time includes starting the team's threads.
    if ((await sh(page, "test -f /usr/lib/ossys-sysroot/include/omp.h && echo yes")) === "yes\n") {
      await sh(page, String.raw`printf '#include <omp.h>\n#include <stdio.h>\n#include <stdlib.h>\nint main(int c, char **v) {\n  int n = atoi(v[1]), team = 0; double s = 0;\n  omp_set_num_threads(n);\n  double t0 = omp_get_wtime();\n#pragma omp parallel\n  {\n#pragma omp single\n    team = omp_get_num_threads();\n  }\n  double t1 = omp_get_wtime();\n#pragma omp parallel for reduction(+ : s)\n  for (int i = 0; i < 4000000; i++) { double x = i * 1e-6; for (int k = 0; k < 200; k++) x = x * 0.999 + 1e-3; s += x; }\n  double t2 = omp_get_wtime();\n  printf("team %%d sum %%.6g\\n", team, s);\n  fprintf(stderr, "first region %%.1f ms, loop %%.1f ms\\n", (t1 - t0) * 1e3, (t2 - t1) * 1e3);\n  return 0;\n}\n' > omp.c`);
      const omp = await timed(page, "clang -O2 -fopenmp omp.c -o omp");
      expect(omp.out).toBe("");
      fig.push(`clang -O2 -fopenmp omp.c: ${omp.s} s`);
      for (const n of [1, 4]) {
        const out = await sh(page, `./omp ${n}`);
        expect(out).toContain(`team ${n} sum 7.27459e+06\n`);
        fig.push(`OpenMP on ${n}: ${out.replace(/^team.*\n/m, "").trim()}`);
      }
    }

    if ((await sh(page, "test -x /usr/bin/mlir-opt && echo yes")) === "yes\n") {
      await sh(page, String.raw`printf 'func.func @mlir_add(%%a: i32, %%b: i32) -> i32 {\n  %%c = arith.addi %%a, %%b : i32\n  %%d = arith.muli %%c, %%c : i32\n  return %%d : i32\n}\n' > add.mlir`);
      await sh(page, String.raw`printf '#include <stdio.h>\nint mlir_add(int, int);\nint main(void) { printf("mlir_add(2, 3) = %%d\\n", mlir_add(2, 3)); return 0; }\n' > add-main.c`);
      const opt = await timed(page, "mlir-opt --convert-arith-to-llvm --convert-func-to-llvm --reconcile-unrealized-casts add.mlir -o add.llvm.mlir");
      expect(opt.out).toBe("");
      const tr = await timed(page, "mlir-translate --mlir-to-llvmir add.llvm.mlir -o add.ll");
      expect(tr.out).toBe("");
      expect(await sh(page, "clang -O2 -Wno-override-module add.ll add-main.c -o add && ./add")).toBe("mlir_add(2, 3) = 25\n");
      fig.push(`mlir-opt (first start): ${opt.s} s, mlir-translate (first start): ${tr.s} s`);
    }
    console.log(`${info.project.name}:\n  ${fig.join("\n  ")}`);
  });

  // CMake (toolchains/ports/cmake) with Ninja, its default generator here: a C project of a library and
  // a program configured with no toolchain file (OSSys is a platform of its own, Platform/ossys.cmake),
  // built and run.
  test("cmake configures and builds a C project with ninja, and it runs", async ({ page }, info) => {
    test.setTimeout(900_000);
    await boot(page);
    const have = await sh(page, "test -x /usr/bin/llvm && test -x /usr/bin/cmake && echo yes");
    test.skip(have !== "yes\n", `the image has no compiler or no cmake (${JSON.stringify(have)})`);
    expect(await sh(page, "cmake --version | head -1")).toBe("cmake version 4.5.1\n");
    expect(await sh(page, "command -v cc c++ clang")).toBe("/usr/bin/cc\n/usr/bin/c++\n/usr/bin/clang\n"); // OSSys's own, ahead of any Linux root's
    // (Never cd: the prompt would change.)
    await sh(page, "mkdir -p proj");
    await sh(page, String.raw`printf 'cmake_minimum_required(VERSION 3.20)\nproject(hello VERSION 1.2 LANGUAGES C)\nconfigure_file(config.h.in config.h)\nadd_library(greet greet.c)\nadd_executable(hello main.c)\ntarget_include_directories(hello PRIVATE ${"$"}{CMAKE_CURRENT_BINARY_DIR})\ntarget_link_libraries(hello PRIVATE greet)\n' > proj/CMakeLists.txt`);
    await sh(page, String.raw`printf '#define VERSION "@PROJECT_VERSION@"\n' > proj/config.h.in`);
    await sh(page, String.raw`printf 'int greet(void) { return 42; }\n' > proj/greet.c`);
    await sh(page, String.raw`printf '#include <stdio.h>\n#include "config.h"\nint greet(void);\nint main(void) { printf("hello from CMake %%s, %%d\\n", VERSION, greet()); return 0; }\n' > proj/main.c`);
    const configure = await timed(page, "cmake -S proj -B proj/build");
    expect(configure.out).toContain("The C compiler identification is Clang 23.1.0");
    expect(configure.out).toContain("Build files have been written to: /home/proj/build");
    const build = await timed(page, "cmake --build proj/build");
    expect(build.out).toContain("Linking C executable hello");
    expect(await sh(page, "proj/build/hello")).toBe("hello from CMake 1.2, 42\n");
    expect(await sh(page, "grep CMAKE_MAKE_PROGRAM: proj/build/CMakeCache.txt")).toBe("CMAKE_MAKE_PROGRAM:FILEPATH=/usr/bin/ninja\n");
    const again = await timed(page, "cmake --build proj/build");
    expect(again.out).toContain("no work to do");
    console.log(`${info.project.name}: cmake configure ${configure.s} s, build ${build.s} s, nothing to do ${again.s} s`);
  });
  // Stop points (ADR 0150; packages/personalities/src/stops.ts): a program clang built here with -g (no loop checks,
  // no Asyncify: the linker is wasm-ld as it is) is rewritten as it is loaded, and debugged from another program
  // built here, a ptrace tracer (<ossys/ptrace.h>); this test reads the DWARF. The call stack is the engine's own
  // (an Error's stack), so this is what tries both engines: Firefox shows the innermost 128 frames at most.
  test("a program clang builds with -g is debugged by stop points: a breakpoint, the call stack, variables in inner and outer frames, step, next, finish, a call 200 deep, a signal handler, the debugger gone; and what the checks cost", async ({ page }, info) => {
    test.setTimeout(900_000);
    await boot(page);
    const have = await sh(page, "test -x /usr/libexec/ossys-ld && echo yes");
    test.skip(have !== "yes\n", `the image has no compiler, or one without ossys-ld (${JSON.stringify(have)})`);
    const fixtures = new URL("../../packages/personalities/test/fixtures/", import.meta.url);
    await put(page, "stops.c", readFileSync(new URL("stops.c", fixtures), "utf8"));
    await put(page, "dbg.c", readFileSync(new URL("stops-debugger.c", fixtures), "utf8"));
    expect(await sh(page, "clang -g stops.c -o stops && clang -O2 dbg.c -o dbg && echo built")).toBe("built\n");
    const packed = await sh(page, `python -c "import base64, zlib; print(base64.b64encode(zlib.compress(open('stops', 'rb').read(), 9)).decode())"`);
    const dbg = new Session(plan(inflateSync(Buffer.from(packed.trim(), "base64"))), (line) => sh(page, line, 60_000, "(dbg) "));
    const fig: string[] = [];
    const first = "got 115, again 109, x 21, total 61\n";

    // It stops before it begins; a breakpoint inside the recursive function, reached twice.
    expect(dbg.took(await sh(page, "./dbg ./stops more", 60_000, "(dbg) "))).toBe(-1);
    const line20 = await dbg.mark(20, true);
    expect(await dbg.resume(COMMAND.go)).toBe(line20);
    expect(dbg.where()).toBe("descend:20 < main:99");
    expect([await dbg.read("depth"), await dbg.read("scale"), await dbg.read("at", 0, true), await dbg.read("label"), await dbg.read("squares"), await dbg.read("total")])
      .toEqual([1, 1.5, { x: 11, y: 2.5 }, "hello, stops", [1, 4, 9, 16], 7]);
    expect([await dbg.read("p", 1), await dbg.read("label", 1), await dbg.read("argc", 1)]).toEqual([{ x: 11, y: 2.5 }, "hello, stops", 2]);
    expect(await dbg.resume(COMMAND.go)).toBe(line20);
    expect(dbg.where()).toBe("descend:20 < descend:22 < main:99");
    expect([await dbg.read("depth"), await dbg.read("depth", 1), await dbg.read("scale"), await dbg.read("scale", 1), await dbg.read("p", 2)]).toEqual([2, 1, 3, 1.5, { x: 13, y: 2.5 }]);
    await dbg.mark(20, false);
    // A statement at a time, into a call; out of it; a line at a time over returns and over a call.
    expect(await dbg.line(COMMAND.step)).toBe("descend:21 < descend:22 < main:99");
    expect(await dbg.line(COMMAND.step)).toBe("descend:22 < descend:22 < main:99");
    expect(await dbg.line(COMMAND.step)).toBe("descend:18 < descend:22 < descend:22 < main:99");
    expect([await dbg.read("depth"), await dbg.read("depth", 1), await dbg.read("depth", 2), await dbg.read("argc", 3)]).toEqual([3, 2, 1, 2]);
    await dbg.resume(COMMAND.finish);
    expect(dbg.where()).toBe("descend:23 < descend:22 < main:99");
    expect([await dbg.read("below"), await dbg.read("depth")]).toEqual([112, 2]);
    expect(await dbg.line(COMMAND.next)).toBe("descend:26 < descend:22 < main:99");
    expect(await dbg.line(COMMAND.next)).toBe("descend:23 < main:99");
    expect(await dbg.line(COMMAND.next)).toBe("descend:26 < main:99");
    expect(await dbg.line(COMMAND.next)).toBe("main:100");
    expect(await dbg.line(COMMAND.next)).toBe("main:101");
    expect([await dbg.read("got"), await dbg.read("again"), await dbg.read("total")]).toEqual([115, 109, 61]);

    // A call 200 deep: a line over it; then at its bottom, where the engine may not show the whole stack (the frames
    // it shows are right, and their variables); out of the innermost and a line on, which count no frames.
    await dbg.to(84);
    expect(await dbg.line(COMMAND.next)).toBe("more:85 < main:102");
    expect(await dbg.read("d")).toBe(200);
    expect(await dbg.line(COMMAND.step)).toBe("deep:39 < more:85 < main:102");
    await dbg.to(41);
    const names = dbg.frames().filter((f) => f.fn).map((f) => f.name);
    fig.push(`at the bottom of a call 200 deep the stack shows ${dbg.frames().length} frames, ${names.length} of them the program's own${dbg.cut ? ", the outermost cut off" : ""}`);
    if (dbg.cut) {
      expect(info.project.name).toContain("firefox");
      expect(names.length).toBeGreaterThan(100);
      expect(names.every((n) => n === "deep")).toBe(true);
    } else expect(names.join(" ")).toBe(`${"deep ".repeat(201)}more main`);
    expect([await dbg.read("here"), await dbg.read("n", 1), await dbg.read("n", 100)]).toEqual([0, 1, 100]);
    await dbg.resume(COMMAND.finish);
    expect([dbg.where().slice(0, 20), await dbg.read("n")]).toEqual(["deep:42 < deep:40 < ", 1]);
    expect([(await dbg.line(COMMAND.next)).slice(0, 20), await dbg.read("n")]).toEqual(["deep:42 < deep:40 < ", 2]);

    // A frame that is not of a fixed size as an outer frame; and a signal handler, reached through the system's frames.
    await dbg.to(57);
    expect(await dbg.line(COMMAND.step)).toBe("sum:45 < rows:57 < more:86 < main:102");
    expect([await dbg.read("before", 1), await dbg.read("copy", 1), await dbg.read("e", 2), await dbg.read("argc", 3)]).toEqual([10, "abc", 200, 2]);
    await dbg.to(64);
    expect(dbg.where()).toBe("caught:64 < more:87 < main:102");
    expect([await dbg.read("signal"), await dbg.read("r", 1), await dbg.read("label", 2)]).toEqual([10, 157, "hello, stops"]);

    // The debugger gone, a breakpoint still set: the program sees that its process is no more, and runs to its end.
    await dbg.mark(89, true);
    expect(await sh(page, "q")).toBe("");
    await expect.poll(() => sh(page, "cat stops.out"), { timeout: 30_000 }).toBe(`${first}deep 200 200, rows 157, signals 10, forked -1\n`);

    // To its end under the debugger: its status. And what the checks cost with no breakpoint set: the loop (three
    // statements a turn, 300 million turns), debugged and not, in turn.
    expect(dbg.took(await sh(page, "./dbg ./stops", 60_000, "(dbg) "))).toBe(-1);
    expect(dbg.took(await sh(page, "g"))).toBeNull();
    expect(dbg.end![0]).toBe(96);
    expect(await sh(page, "cat stops.out")).toBe(first);
    const plain: number[] = [], checked: number[] = [];
    for (let i = 0; i < 3; i++) {
      dbg.took(await sh(page, "./dbg -plain ./stops 300000000"));
      plain.push(dbg.end![1]);
      expect(dbg.took(await sh(page, "./dbg ./stops 300000000", 60_000, "(dbg) "))).toBe(-1);
      dbg.took(await sh(page, "g"));
      checked.push(dbg.end![1]);
      expect(dbg.end![0]).toBe(0);
    }
    const median = (v: number[]) => [...v].sort((a, b) => a - b)[1]!;
    fig.push(`the loop not debugged ${plain.join(", ")} ms, with its checks and no breakpoint ${checked.join(", ")} ms: ${(median(checked) / median(plain)).toFixed(2)} times (medians)`);
    console.log(`${info.project.name}: stop points\n  ${fig.join("\n  ")}`);
  });

  // lldb on the stub (ADR 0160), for what only an engine shows: the call stack its error tells after a trap, and one cut
  // at the innermost frames (Firefox), where lldb must still tell a frame from those deeper.
  test("lldb: next and finish inside a recursion 200 deep stop in the right call, and a trap is a stop at its line, with its variables; a program with threads", async ({ page }) => {
    test.setTimeout(300_000);
    await boot(page);
    test.skip((await sh(page, "test -x /usr/bin/lldb && echo yes")) !== "yes\n", "the image has no lldb (toolchains/ports/lldb)");
    await put(page, "deep.c", ["int down(int n) {", "  int r = 0;", "  if (n > 0)", "    r = down(n - 1);", "  r += 1;", "  return r;", "}",
      "static int divide(int a, int b) {", "  int before = a + 1;", "  return a / b + before;", "}", "int main(void) {", "  return divide(down(200), 0);", "}", ""].join("\n"));
    expect(await sh(page, "clang -g deep.c -o deep")).toBe("");
    const said = await sh(page, `lldb -b -o 'breakpoint set -f deep.c -l 4 -c "n == 30"' -o run -o 'breakpoint delete -f' -o next -o finish -o continue -k 'frame variable' -k continue -k quit ./deep >o 2>&1; grep -aoE 'stop reason = .*|frame #0: .*|^\\(int\\) .*|status = .*' o | sed 's/frame.*\`//'`);
    expect(said.split("\n")).toEqual(["stop reason = breakpoint 1.1", "down(n=30) at deep.c:4:14", "stop reason = step over", "down(n=30) at deep.c:5:5", "stop reason = step out", "down(n=31) at deep.c:4:9",
      "stop reason = signal SIGFPE", "divide(a=201, b=0) at deep.c:10:12", "(int) a = 201", "(int) b = 0", "(int) before = 202", "status = 134 (0x00000086)", ""]);
    // A program with threads: every hit of a breakpoint, whichever thread's; one stopped, another's stack and variables; a thread's abort.
    await put(page, "threads.c", readFileSync(new URL("../../packages/personalities/test/fixtures/threads.c", import.meta.url), "utf8"));
    expect(await sh(page, "clang -g -pthread threads.c -o threads")).toBe("");
    const hits = await sh(page, "lldb -b -o 'b turn' -o 'br modify -G true 1' -o 'b threads.c:57' -o run -o 'br list 1' -o c -o quit ./threads >o 2>&1; grep -aoE '1.1: .*hit count = [0-9]+|sums .* [0-9]|status = .*' o | sed 's/.*hit/hit/'");
    expect(hits).toBe("hit count = 8\nsums 10 100, turns 8, spun 1\nstatus = 0 (0x00000000)\n");
    const threads = await sh(page, "lldb -b -o run -k 'frame select 3' -k 'frame variable by' -k 'thread select 1' -k 'up 5' -k 'frame variable argc zero' -k c -k quit ./threads -- more >o 2>&1; grep -aoE 'stop reason = .*|^\\(int\\) .*|main\\(argc.*' o | sed 's/(argc.*)/()/'");
    expect(threads).toMatch(/^stop reason = signal SIGABRT\n\(int\) by = 0\n(.*\n)*main\(\) at threads\.c:60:\d+\n\(int\) argc = 2\n\(int\) zero = 0\n/);
    // (`debug` shows the line itself where it has the source; what it says follows its prompt.)
    const small = await sh(page, "printf '%s\\n' 'break turn' run 'info threads' delete next continue quit | debug ./threads >o 2>&1; grep -aoE 'in a call from main|\\(debug\\) 15|spun 1' o");
    expect(small).toBe("in a call from main\n(debug) 15\nspun 1\n");
  });
});
