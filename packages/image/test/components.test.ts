// A component's `apps-need` (packages/image/src/components.ts): the file of the ports' output an application stands on,
// one for all the component's applications or one an application.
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
