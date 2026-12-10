// The mount table as text: shared by FileSwitch (/etc/mtab) and ProcFS (/proc/mounts,
// /proc/self/mountinfo), so that both say the same thing in the same words.

/** One mount: where it is, the filing system on it and that filing system's volume name. */
export interface MountRow {
  path: string;
  /** The volume name ("image", "ramfs"): the first field of a line. */
  label: string;
  /** The kind of filing system ("httpfs", "memfs"). */
  fsType: string;
  readOnly: boolean;
  /** The device number of the filing system (major in the high 32 bits, minor in the low 32). */
  dev: bigint;
}

/** A field of a line, with spaces, tabs, newlines and backslashes written as octal escapes. */
export const escapeField = (text: string): string => text.replace(/[\\ \t\n]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);

/**
 * A mount's options: ro or rw, and always nosuid, which is what OSSys does: exec keeps
 * the set-user-ID and set-group-ID bits of a file but never takes them up, as Linux on a nosuid mount.
 */
const optionsOf = (m: MountRow) => `${m.readOnly ? "ro" : "rw"},nosuid`;

/** The table as /etc/mtab and /proc/mounts have it: "source mount-point type options 0 0". */
export function formatMtab(rows: readonly MountRow[]): string {
  return rows.map((m) => `${[m.label, m.path, m.fsType, optionsOf(m), 0, 0].map((f) => escapeField(String(f))).join(" ")}\n`).join("");
}

/**
 * The table as /proc/self/mountinfo has it (proc(5)): "id parent major:minor root mount-point
 * options - type source super-options". Mounts are numbered from 1 in table order; the
 * parent is the mount the path lies on (the root's parent is itself). There are no optional
 * fields, and a filing system is always mounted from its own root.
 */
export function formatMountinfo(rows: readonly MountRow[]): string {
  const within = (path: string, prefix: string) => prefix === "/" || path === prefix || path.startsWith(`${prefix}/`);
  return rows.map((m, i) => {
    let parent = i;
    rows.forEach((p, j) => {
      if (j !== i && p.path !== m.path && within(m.path, p.path) && (parent === i || p.path.length > rows[parent]!.path.length)) parent = j;
    });
    return `${i + 1} ${parent + 1} ${m.dev >> 32n}:${m.dev & 0xffffffffn} / ${escapeField(m.path)} ${optionsOf(m)} - ${escapeField(m.fsType)} ${escapeField(m.label)} ${m.readOnly ? "ro" : "rw"}\n`;
  }).join("");
}
