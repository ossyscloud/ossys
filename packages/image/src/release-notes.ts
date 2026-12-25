/**
 * The release notes, `CHANGELOG.md` at the base's root (ADR 0107): what `scripts/release-notes.ts` checks and cuts.
 *
 * The file is a title and its words, then `## Unreleased` (what the next release has so far, in `###` groups of `-`
 * lines, never on the page), then a section a minor release, newest first: `## 1.3 (14 to 19 December 2026)`. Within
 * a minor's section each release has its own part, newest first: `### 1.3.5 (19 December 2026)` and its `-` lines for
 * a patch, and last `### 1.3.0 (14 December 2026)` with the minor's own notes in `####` groups.
 */

export const UNRELEASED = "## Unreleased";
/** The words under `## Unreleased` that say it is not shown (changelog.ts in the desktop leaves them out too). */
export const UNRELEASED_NOTE = "Not yet released. This section is not shown on the public page.";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

interface Section { heading: string; lines: string[] }
interface Parsed { head: string[]; sections: Section[] }

function parse(text: string): Parsed {
  const head: string[] = [], sections: Section[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.startsWith("## ")) sections.push({ heading: line, lines: [] });
    else (sections.at(-1)?.lines ?? head).push(line);
  }
  return { head, sections };
}

const join = (p: Parsed): string => {
  const trim = (lines: string[]) => { const l = [...lines]; while (l.length && l.at(-1) === "") l.pop(); while (l.length && l[0] === "") l.shift(); return l; };
  const parts = [trim(p.head).join("\n"), ...p.sections.map((s) => [s.heading, "", ...trim(s.lines)].join("\n").trimEnd())];
  return `${parts.join("\n\n")}\n`;
};

/** A version "x.y.z", or why not. */
function versionOf(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) throw new Error(`'${v}' is not a version of the form 1.4.0`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** A date as the file writes it ("24 December 2026"), from "2026-12-24" or already so. */
export function dateOf(text: string): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (iso) {
    const month = MONTHS[Number(iso[2]) - 1];
    if (!month || Number(iso[3]) < 1 || Number(iso[3]) > 31) throw new Error(`'${text}' is not a date`);
    return `${Number(iso[3])} ${month} ${iso[1]}`;
  }
  const plain = /^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(text.trim());
  if (!plain || !MONTHS.includes(plain[2]!)) throw new Error(`'${text}' is not a date (2026-12-24, or 24 December 2026)`);
  return text.trim();
}

/** A minor's dates, from its first release to its last: "14 to 19 December 2026", "30 December 2026 to 2 January 2027". */
function range(first: string, last: string): string {
  if (first === last) return first;
  const [d1, m1, y1] = first.split(" "), [, m2, y2] = last.split(" ");
  if (y1 === y2 && m1 === m2) return `${d1} to ${last}`;
  if (y1 === y2) return `${d1} ${m1} to ${last}`;
  return `${first} to ${last}`;
}
/** The first date a minor's heading names. */
function firstDate(heading: string): string | null {
  const inside = /\(([^)]*)\)\s*$/.exec(heading)?.[1];
  if (!inside) return null;
  const to = inside.split(" to ");
  if (to.length === 1) return inside;
  const last = to[1]!.split(" ");
  const first = to[0]!.split(" ");
  // ("14 to 19 December 2026": the month and year are the last's; "30 November to 2 December 2026": the year.)
  return first.length === 1 ? `${first[0]} ${last[1]} ${last[2]}` : first.length === 2 ? `${first[0]} ${first[1]} ${last[2]}` : to[0]!;
}

const minorOf = (s: Section) => /^## (\d+\.\d+)\b/.exec(s.heading)?.[1] ?? null;

/** The lines of Unreleased that are its content: everything but its note and blank lines at its ends. */
function content(s: Section): string[] {
  const lines = s.lines.filter((l) => l.trim() !== UNRELEASED_NOTE);
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines;
}
const items = (lines: string[]) => lines.filter((l) => /^- /.test(l));

/** A release's heading within its minor's section. */
const releaseHeading = (version: string, day: string) => `### ${version} (${day})`;
const isRelease = (line: string, version: string) => line.startsWith(`### ${version} `) || line.trim() === `### ${version}`;

/** Whether a version has its notes already: its part ("### x.y.z (...)") in its minor's section. */
export function released(text: string, version: string): boolean {
  const [x, y] = versionOf(version);
  const section = parse(text).sections.find((s) => minorOf(s) === `${x}.${y}`);
  return !!section && section.lines.some((l) => isRelease(l, version));
}

/** What is wrong before a release of `version` (an empty list: nothing). */
export function check(text: string, version: string): string[] {
  const wrong: string[] = [];
  const unreleased = parse(text).sections.find((s) => s.heading.trim() === UNRELEASED);
  if (!unreleased) wrong.push(`there is no '${UNRELEASED}' section`);
  else if (items(content(unreleased)).length === 0) wrong.push(`'${UNRELEASED}' is empty: say what this release brings first`);
  if (released(text, version)) wrong.push(`${version} has its notes already: is the version in packages/image/root/sys/version bumped?`);
  return wrong;
}

/**
 * Unreleased's notes made `version`'s, released on `date`, and an empty Unreleased left. A minor (x.y.0) becomes a new
 * section below Unreleased, its notes under "### x.y.0 (date)" with their groups one level down; a patch becomes a
 * part of its minor's section, "### x.y.z (date)", put first there: every line, from whichever group, in one list,
 * and the section's dates run to `date`.
 */
export function cut(text: string, version: string, date: string): string {
  const [x, y, z] = versionOf(version);
  const day = dateOf(date);
  const wrong = check(text, version);
  if (wrong.length) throw new Error(wrong.join("; "));
  const p = parse(text);
  const at = p.sections.findIndex((s) => s.heading.trim() === UNRELEASED);
  const notes = content(p.sections[at]!);
  p.sections[at] = { heading: UNRELEASED, lines: ["", UNRELEASED_NOTE, ""] };
  if (z === 0) {
    if (p.sections.some((s) => minorOf(s) === `${x}.${y}`)) throw new Error(`${x}.${y} has a section already`);
    const own = notes.map((l) => (l.startsWith("### ") ? `#${l}` : l));
    p.sections.splice(at + 1, 0, { heading: `## ${x}.${y} (${day})`, lines: ["", releaseHeading(version, day), "", ...own, ""] });
    return join(p);
  }
  const section = p.sections.find((s) => minorOf(s) === `${x}.${y}`);
  if (!section) throw new Error(`${x}.${y} has no section to put ${version} in: release ${x}.${y}.0 first`);
  // (A line continued on the next, indented, goes with it.)
  const lines: string[] = [];
  for (const l of notes) {
    if (/^- /.test(l)) lines.push(l);
    else if (/^\s+\S/.test(l) && lines.length) lines[lines.length - 1] += ` ${l.trim()}`;
  }
  // (Before the section's first release, after any words of its own.)
  let first = section.lines.findIndex((l) => l.startsWith("### "));
  if (first < 0) first = section.lines.length;
  section.lines.splice(first, 0, releaseHeading(version, day), "", ...lines, "");
  const from = firstDate(section.heading);
  section.heading = `## ${x}.${y} (${from ? range(from, day) : day})`;
  return join(p);
}
