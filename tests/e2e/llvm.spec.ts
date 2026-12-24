import { expect, test, type Page } from "@playwright/test";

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

/** Types a command at the bash prompt and returns what it printed before the next prompt. */
async function sh(page: Page, line: string, timeout = 120_000): Promise<string> {
  const before = (await consoleText(page).textContent()) ?? "";
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await expect(async () => {
    const now = (await consoleText(page).textContent()) ?? "";
    expect(now.length).toBeGreaterThan(before.length + line.length);
    expect(now.endsWith(PROMPT)).toBe(true);
  }).toPass({ timeout });
  const now = (await consoleText(page).textContent()) ?? "";
  return now.slice(before.length + line.length + 1, -PROMPT.length);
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
});
