// OSSys's build number and the commits an image is built from. The one place they are
// computed: the image builder (cli.ts, /sys/version and /sys/components) and the page's build (packages/desktop/vite.config.ts,
// __OSSYS_BUILD__) both ask here, so the two always agree.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository's root (the base repository this file is in). */
export const REPO = fileURLToPath(new URL("../../..", import.meta.url));

const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** The fixed number added to the commit count: the root file `version-offset` (lines starting with # are comments; 0 without it). */
export function versionOffset(repo = REPO): number {
  const file = join(repo, "version-offset");
  if (!existsSync(file)) return 0;
  const text = readFileSync(file, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("").trim();
  if (!/^\d+$/.test(text)) throw new Error(`version-offset: "${text}" is not a whole number`);
  return Number(text);
}

/** The build number n of OSSys's version `<version>_<n>`: the base repository's commit count plus the offset ("" outside a repository). */
export function buildNumber(repo = REPO): string {
  let count: string;
  try { count = git(repo, "rev-list", "--count", "HEAD"); } catch { return ""; }
  return /^\d+$/.test(count) ? String(Number(count) + versionOffset(repo)) : "";
}

/** One component as the root `components.json` names it (`commit` null while it still lives in the base's tree). */
interface Component { repository?: string; commit?: string | null; licence?: string; required?: boolean; path?: string }

/**
 * What /sys/components says: the base's commit, then each component with its pinned commit ("in tree" while it has none),
 * its licence and its repository. The base's line is "unknown" outside a repository; with no `components.json`, only it.
 */
export function componentsText(repo = REPO): string {
  let base = "unknown";
  try {
    base = git(repo, "rev-parse", "HEAD");
    if (git(repo, "status", "--porcelain", "--untracked-files=no")) base += " (with changes not committed)";
  } catch { /* no repository */ }
  const lines = [
    "# The commits this image of OSSys was built from: the base repository's, then each component's pin.",
    "# name\tcommit\tlicence\trepository",
    `ossys\t${base}\tBSD-3-Clause\t-`,
  ];
  const file = join(repo, "components.json");
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const all = (parsed.components && typeof parsed.components === "object" ? parsed.components : parsed) as Record<string, unknown>;
    for (const name of Object.keys(all).sort()) {
      const c = all[name];
      if (!c || typeof c !== "object" || Array.isArray(c) || name.startsWith("$")) continue;
      const { commit, licence, repository } = c as Component;
      lines.push(`${name}\t${commit || "in tree"}\t${licence || "-"}\t${repository || "-"}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
