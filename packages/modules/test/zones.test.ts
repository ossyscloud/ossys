import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fixedZone, posixZone, ZONES } from "../../desktop/src/zones.ts";

describe("time zones", () => {
  it("writes a fixed offset as a POSIX rule, whose sign runs the other way", () => {
    expect(fixedZone(0)).toBe("UTC0");
    expect(fixedZone(330)).toBe("<+0530>-5:30");
    expect(fixedZone(-180)).toBe("<-03>3");
    expect(fixedZone(60)).toBe("<+01>-1");
  });

  it("follows the browser when nothing is chosen, by rule if it knows the zone", () => {
    expect(posixZone("", { name: "Europe/London", minutesEast: 60 })).toBe("GMT0BST,M3.5.0/1,M10.5.0");
    expect(posixZone("Automatic", { name: "Asia/Kathmandu", minutesEast: 345 })).toBe("<+0545>-5:45");
    expect(posixZone("America/New_York", { name: "Europe/London", minutesEast: 0 })).toBe("EST5EDT,M3.2.0,M11.1.0");
    expect(posixZone("Nowhere/Special")).toBe("UTC0");
    expect(posixZone("")).toBe("UTC0");
    // The zones Configure's System pane offers are the table's (the page works out the rule).
    const pane = JSON.parse(readFileSync(new URL("../../apps/!Configure/Sections/System.json", import.meta.url), "utf8")) as { controls: unknown[][] };
    expect(pane.controls.find((c) => c[1] === "time.zone")![4]).toEqual(["Automatic", ...Object.keys(ZONES)]);
  });
});
