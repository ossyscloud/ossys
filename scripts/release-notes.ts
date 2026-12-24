// pnpm release-notes: the release notes, CHANGELOG.md at the base's root, which the page's "What's new" is made from
// (ADR 0107; the work in packages/image/src/release-notes.ts). Plain Node, no dependency.
//
//   pnpm release-notes --check                 fails if `## Unreleased` says nothing, or if the version of OSSys
//                                              (packages/image/root/sys/version) has its notes already (not bumped)
//   pnpm release-notes --cut <version> <date>  makes Unreleased's notes that version's (a minor's own section; a
//                                              patch folded into its minor's "Fixes and smaller changes", each line
//                                              marked with the version), and leaves Unreleased empty. The date is
//                                              2026-12-24 or 24 December 2026.
//
// A release is then tagged in git, from 1.4 on: `git tag v1.4.0` on the commit that bumps the version.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { check, cut } from "../packages/image/src/release-notes.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const file = `${root}CHANGELOG.md`;
const current = () => readFileSync(`${root}packages/image/root/sys/version`, "utf8").trim().replace(/^OSSys /, "");

const [how, version, date] = process.argv.slice(2);
try {
  if (how === "--check") {
    const v = current(), wrong = check(readFileSync(file, "utf8"), v);
    for (const w of wrong) console.error(`release-notes: ${w}`);
    if (wrong.length) process.exit(1);
    console.log(`release-notes: CHANGELOG.md is ready for ${v}`);
  } else if (how === "--cut" && version && date) {
    writeFileSync(file, cut(readFileSync(file, "utf8"), version, date));
    console.log(`release-notes: Unreleased's notes are now ${version}'s, and Unreleased is empty`);
  } else {
    console.error("usage: pnpm release-notes --check | --cut <version> <date>");
    process.exit(2);
  }
} catch (e) {
  console.error(`release-notes: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
