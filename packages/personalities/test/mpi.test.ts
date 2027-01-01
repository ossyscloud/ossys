// MPI (toolchains/ports/mpich, ADR 0208) on the whole stack in Node: mpiexec starts ranks, each a process, which talk
// through memory they share; and a rank that fails ends them all.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shutDown } from "../../test-kit/src/index.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const programs = new URL("../../../.cache/programs/mpi/", import.meta.url);
const mpiexec = new URL("usr/bin/mpiexec", out);

// (No MPI in an image without the compilers, OSSYS_LLVM=0.)
describe.skipIf(!existsSync(mpiexec))("MPI", () => {
  let s: Stack;
  beforeAll(async () => {
    const files: Record<string, URL> = { "bin/bash": new URL("bin/bash", out), "usr/bin/mpiexec": mpiexec, "usr/bin/hydra_pmi_proxy": new URL("usr/bin/hydra_pmi_proxy", out) };
    for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
    for (const name of ["mpitest", "mpiftest", "mpif08test"]) files[`bin/${name}`] = new URL(`${name}.wasm`, programs);
    s = await bootStack(files);
  }, 60_000);
  afterAll(async () => { await shutDown(s); });
  const bash = (script: string): Promise<string> => s.run(`/bin/bash -c "${script}"`, 60_000);

  it("four ranks exchange messages short and long, reduce, and stand in a grid", async () => {
    expect(await bash("mpiexec -n 4 mpitest; echo $?")).toBe("ranks 4 messages right sum 6 grid 2x2 last at 1,1 between 2 and 2\n0\n");
  }, 60_000);

  it("Fortran: mpif.h with a COMMON block and a string, and mpi_f08 with a section and a file", async () => {
    expect(await bash("mpiexec -n 3 mpiftest; echo $?")).toBe("sum  6 from  2 source  2 table 21 a string    \n0\n");
    expect(await bash("cd /tmp; mpiexec -n 3 mpif08test; echo $?")).toBe("a string kept got  8 file  33\n0\n");
  }, 60_000);

  it("a rank that aborts, or is killed, ends all, and none is left", async () => {
    expect(await bash("mpiexec -n 4 mpitest abort 2>&1; echo $?")).toMatch(/MPI_Abort\(MPI_COMM_WORLD, 7\) - process 3\n7\n$/);
    expect(await bash("mpiexec -n 4 mpitest die 2>&1; echo $?")).toMatch(/BAD TERMINATION[^]*\n9\n$/);
    // (None is left waiting for another that has gone.)
    const left = (): string[] => s.kernel.processes().filter((p) => p.running && /mpi/.test(p.name)).map((p) => p.name);
    await expect.poll(left).toEqual([]);
  }, 60_000);
});
