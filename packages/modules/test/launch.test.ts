// The plain form of an application's !Run, as the modules read it (launch.ts). The
// Filer's reading in C (packages/apps/!Filer/plain.c) is held to the same cases by
// packages/personalities/test/run-plain.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applicationOf, plainRun, runImagesOf } from "../src/launch.ts";
import { matches, memberOf, notMember, offIn, parseManifest, refusal, type Manifest } from "../src/personalities.ts";

interface Case { name: string; script: string; path?: string; app?: string; expect: { argv: string[]; rest: boolean; set: [string, string][] } | null }
const { cases } = JSON.parse(readFileSync(new URL("./fixtures/plain-run.json", import.meta.url), "utf8")) as { cases: Case[] };

describe("an application's !Run of the plain form", () => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(plainRun(c.script, c.path ?? "/apps/!Ex/!Run", c.app ?? "/apps/!Ex")).toEqual(c.expect);
  });

  it("is an application's only: its !Run in a directory named !Something", () => {
    expect(applicationOf("/apps/!Edit/!Run")).toBe("/apps/!Edit");
    expect(runImagesOf("/apps/Games/!X/!Run")).toEqual(["/apps/Games/!X/!RunImage", "/apps/Games/!X/!RunImage.py", "/apps/Games/!X/!RunImage.js"]);
    expect([applicationOf("/bin/!Run"), applicationOf("/apps/!/!Run"), applicationOf("/apps/!Edit/!Run.py"), applicationOf("!Edit/!Run"), runImagesOf("").length]).toEqual([null, null, null, null, 0]);
  });
});

describe("the personalities' manifests and recognition table", () => {
  it("reads the system's manifests, refuses ill-formed ones, and matches by name and magic, never WebAssembly or #!", () => {
    const dir = new URL("../../image/root/usr/lib/personalities/", import.meta.url);
    const read = (url: URL, name: string) => parseManifest(readFileSync(url, "utf8"), name) as Manifest;
    const all = readdirSync(dir).map((n) => read(new URL(n, dir), n));
    expect(all.map((m) => [m.name, m.kind, !!m.fixed, !!m.always])).toEqual([["angus-command", "confined", false, true], ["angus-read", "confined", false, true], ["node", "in-worker", false, false], ["posix", "in-worker", true, false], ["wasi", "in-worker", false, false]]);
    // A confined personality's, as a component brings one (each component's tests read its own manifest so).
    const emu = parseManifest(JSON.stringify({ name: "emu", title: "Emulated programs", version: "0.1.0", kind: "confined", program: "/usr/bin/emu",
      launch: ["/usr/bin/emu", "-run"], recognise: [{ suffix: [",ab1", ",ab2"] }, { extensions: ["emu"] }] }), "emu.json") as Manifest;
    expect([emu.name, emu.kind, !!emu.fixed]).toEqual(["emu", "confined", false]);
    const text = new TextEncoder().encode("PRINT 1\n");
    expect(["prog,ab1", "!Run,AB2", "x.emu"].map((n) => emu.recognise!.some((r) => matches(r, n, text)))).toEqual([true, true, true]);
    expect(["prog,ab3", "prog", "ab1"].map((n) => emu.recognise!.some((r) => matches(r, n, text)))).toEqual([false, false, false]);
    // One for a group: the user's only as a member (nobody said who the user is: everyone's).
    const grouped = { ...emu, group: "emus" };
    expect([memberOf(grouped, new Set(["allusers"])), memberOf(grouped, new Set(["emus"])), memberOf(grouped, null), memberOf(emu, new Set())]).toEqual([false, true, true, true]);
    expect(notMember(grouped)).toBe("Emulated programs are for members of the group emus");
    expect(refusal(emu)).toBe("Emulated programs are turned off (Configure ▸ System ▸ Personalities)");
    // Magic at an offset under a mask; WebAssembly and "#!" are never claimed, whatever a rule says.
    const st = { magic: "601a", offset: 1, mask: "ffff" };
    expect([matches(st, "a.prg", Uint8Array.of(0, 0x60, 0x1a)), matches(st, "a.prg", Uint8Array.of(0x60, 0x1a)), matches({ suffix: [".wasm"] }, "a.wasm", Uint8Array.of(0, 0x61, 0x73, 0x6d)), matches({ suffix: [".sh"] }, "a.sh", new TextEncoder().encode("#!/bin/sh"))]).toEqual([true, false, false, false]);
    const bad = (m: object, name = "x.json") => parseManifest(JSON.stringify(m), name);
    const ok = { name: "x", title: "X programs", version: "0.1.0", kind: "confined", launch: ["/bin/x"], recognise: [{ suffix: [",x"] }] };
    expect(typeof bad(ok)).toBe("object");
    expect([bad(ok, "y.json"), bad({ ...ok, launch: ["x"] }), bad({ ...ok, recognise: [{}] }), bad({ ...ok, recognise: [{ magic: "zz" }] }), bad({ ...ok, fixed: true }), bad({ ...ok, kind: "other" })].every((r) => typeof r === "string")).toBe(true);
    expect(bad({ ...ok, reach: { sockets: ["tmp/x"] } })).toMatch(/whole absolute paths/);
    expect([typeof bad({ ...ok, reach: { settings: { "personalities.x.roms": "ro" } } }), bad({ ...ok, reach: { settings: { "personalities.y.roms": "ro" } } })]).toEqual(["object", expect.stringMatching(/settings are its own/)]);
    // Blink's (the base's): confined, its program anyone's, the X display's sockets reached, only Xossys's listening there
    // (/home/!Boot is read-only for every confined personality, by FileSwitch, not by its manifest).
    const linux = read(new URL("../../../toolchains/ports/blink/personality.json", import.meta.url), "linux-x86_64.json");
    expect([linux.kind, linux.group, linux["program-for-all"], linux.reach?.sockets, linux.reach?.files?.["/home/!Boot"]]).toEqual(["confined", "linux", true, ["/tmp/.X11-unix=Xossys"], undefined]);
    expect([...offIn(" node, emu,,")]).toEqual(["node", "emu"]);
  });
});
