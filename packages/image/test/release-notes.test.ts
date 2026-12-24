import { describe, expect, it } from "vitest";
import { check, cut, released, UNRELEASED_NOTE } from "../src/release-notes.ts";

const sample = (unreleased: string) => `# What's new in OSSys

Words.

## Unreleased

${UNRELEASED_NOTE}
${unreleased}
## 1.3 (14 to 19 December 2026)

### 1.3.5 (19 December 2026)

- Something smaller.

### 1.3.1 (14 December 2026)

- Something else.

### 1.3.0 (14 December 2026)

#### New

- Archives as folders.
`;
const notes = `
### Desktop

- A Welcome window.
- Notifications,
  in a corner.

### Storage

- An S3 bucket.
`;

describe("the release notes' helper", () => {
  it("--check: Unreleased must say something, and the version must not have its notes already", () => {
    expect(check(sample(notes), "1.4.0")).toEqual([]);
    expect(check(sample(notes), "1.3.6")).toEqual([]);
    expect(check(sample(""), "1.4.0")).toEqual(["'## Unreleased' is empty: say what this release brings first"]);
    expect(check(sample(notes), "1.3.0")[0]).toMatch(/^1\.3\.0 has its notes already/);
    expect(check(sample(notes), "1.3.5")[0]).toMatch(/^1\.3\.5 has its notes already/);
    expect(released(sample(notes), "1.3.2")).toBe(false);
  });

  it("--cut of a minor: Unreleased's notes become its own section, and Unreleased is left empty", () => {
    const after = cut(sample(notes), "1.4.0", "2027-01-05");
    expect(after).toBe(`# What's new in OSSys

Words.

## Unreleased

${UNRELEASED_NOTE}

## 1.4 (5 January 2027)

### 1.4.0 (5 January 2027)

#### Desktop

- A Welcome window.
- Notifications,
  in a corner.

#### Storage

- An S3 bucket.

## 1.3 (14 to 19 December 2026)

### 1.3.5 (19 December 2026)

- Something smaller.

### 1.3.1 (14 December 2026)

- Something else.

### 1.3.0 (14 December 2026)

#### New

- Archives as folders.
`);
    expect(check(after, "1.4.1")).toEqual(["'## Unreleased' is empty: say what this release brings first"]);
    expect(() => cut(after, "1.5.0", "2027-01-06")).toThrow(/empty/);
  });

  it("--cut of a patch: a part of its own, first in its minor's section, its lines in one list, the section's dates run on", () => {
    const after = cut(sample(notes), "1.3.6", "2 January 2027");
    expect(after).toContain(`## 1.3 (14 December 2026 to 2 January 2027)

### 1.3.6 (2 January 2027)

- A Welcome window.
- Notifications, in a corner.
- An S3 bucket.

### 1.3.5 (19 December 2026)`);
    expect(after).not.toContain("### Desktop");
    expect(released(after, "1.3.6")).toBe(true);
    expect(cut(sample(notes), "1.3.6", "2026-12-20")).toContain("## 1.3 (14 to 20 December 2026)");
    expect(() => cut(sample(notes), "1.5.1", "2027-01-02")).toThrow(/no section/);
    expect(() => cut(sample(notes), "1.4", "2027-01-02")).toThrow(/not a version/);
  });
});
