// A component's `apps-need` (packages/image/src/components.ts): the file of the ports' output an application stands on,
// one for all the component's applications or one an application.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appNeeds, type ComponentManifest } from "../src/components.ts";

const manifest = (appsNeed?: ComponentManifest["appsNeed"]): ComponentManifest =>
  ({ name: "c", licence: "", required: false, needs: [], ports: [], apps: ["Office/!Write", "Graphics/!Inkscape"], appsNeed, bundles: [], iconsets: [], tests: [] }) as unknown as ComponentManifest;

describe("apps-need", () => {
  it("as one file is every application's", () => {
    const m = manifest("usr/libexec/office/soffice.bin");
    expect(appNeeds(m, "Office/!Write")).toBe("usr/libexec/office/soffice.bin");
    expect(appNeeds(m, "Graphics/!Inkscape")).toBe("usr/libexec/office/soffice.bin");
  });
  it("as an object is the named application's alone", () => {
    const m = manifest({ "Graphics/!Inkscape": "apps/Graphics/!Inkscape/bin/inkscape" });
    expect(appNeeds(m, "Graphics/!Inkscape")).toBe("apps/Graphics/!Inkscape/bin/inkscape");
    expect(appNeeds(m, "Office/!Write")).toBeUndefined();
  });
  it("absent, nothing is needed", () => {
    expect(appNeeds(manifest(), "Office/!Write")).toBeUndefined();
  });
});

describe("the system's scratch files", () => {
  it("have no fixed names of their own in /tmp, which confined programs read and write: small ones go in /run, large ones in /tmp/.ossys (ADR 0178)", () => {
    // What stays there, since others know it by that name (X's sockets and locks), it is a socket (x2go's), or a confined program makes it (Blink's).
    const KNOWN = /^\/tmp\/\.(ossys(\/|,|$)|npm\b|X11-unix|X(%d|\$n|<display>)-lock|x2go-|blink-auxv-|ossys-shm|%s-boot-)/;
    const root = new URL("../../../", import.meta.url), found: string[] = [];
    const look = (dir: string) => {
      for (const e of readdirSync(new URL(dir, root), { withFileTypes: true })) {
        const path = `${dir}${e.name}`;
        if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "test") look(`${path.replaceAll("%", "%25")}/`); continue; }
        if (!e.isFile() || !(/\.(c|cpp|h|py|ts|sh)$/.test(e.name) || !e.name.includes("."))) continue;
        for (const m of readFileSync(new URL(path, root), "utf8").matchAll(/(?<=["'=> ])\/tmp\/\.(?!\.)[^\s"']*|(?<=>)\/tmp\/[^\s"']*/g)) if (!KNOWN.test(m[0])) found.push(`${path}: ${m[0]}`);
      }
    };
    for (const d of ["packages/apps/", "packages/python/", "programs/", "toolchains/ports/"]) look(d);
    // (And the components that are here: what their applications' run scripts redirect to.)
    for (const c of readdirSync(new URL("components/", root))) if (existsSync(new URL(`components/${c}/apps/`, root))) look(`components/${c}/apps/`);
    expect(found).toEqual([]);
  });
});
