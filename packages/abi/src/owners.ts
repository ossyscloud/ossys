// Who owns a file. One person uses OSSys at a time, and every process runs as them,
// so owners are not kept per file: they follow from where a file is. The system's own filing
// systems (the image, FileSwitch's directories, DevFS but its terminals) are root's; everything else
// (MemFS's /home and /tmp, ProcFS, OPFSFS, HostFS) is the user's. Shared by FileSwitch and the POSIX
// personality, which decide by the device number already in a stat: no call, no stored owner.
//
// A group's directory of the image is root's, in that group: HTTPFS gives what is in
// it the device number GROUP_IMAGE_MAJOR:<gid>, so its group, too, follows from where it is.
import type { FsFileType } from "../generated/abi.ts";

/** FileSwitch's own directories, the image, DevFS (their stats' `dev`). */
const VIRTUAL_DEV = 1n, IMAGE_DEV = 2n, DEVFS_DEV = 3n;

/** The major device number of a group's directory of the image; its minor is the group's gid. */
export const GROUP_IMAGE_MAJOR = 2n;
/** `nogroup`'s gid, which /etc/group lists and no group of a gate's may have. */
export const NO_GROUP = 65534;

/** The device number of a group's directory of the image. */
export function groupImageDev(gid: number): bigint { return (GROUP_IMAGE_MAJOR << 32n) | BigInt(gid >>> 0); }

/** The group a device number says owns what is on it (a group's directory of the image), or null: the owner's own. */
export function groupOfDev(dev: bigint): number | null { return dev >> 32n === GROUP_IMAGE_MAJOR ? Number(dev & 0xffffffffn) : null; }

/** Whether a device is the image's, a group's part of it included (read-only). */
export function imageDev(dev: bigint): boolean { return dev === IMAGE_DEV || dev >> 32n === GROUP_IMAGE_MAJOR; }

/**
 * Whether root owns what a stat describes. `rdev` is a character device's number, where known: the
 * terminals (/dev/ttyN, major 4, and /dev/pts/N, 136) are the user's. A character device of DevFS whose
 * number is not known counts as the user's: its owner's bits are then what decide, which for DevFS's
 * other devices (0666) is the same answer.
 */
export function rootOwns(dev: bigint, kind: FsFileType, rdev?: bigint): boolean {
  if (dev === VIRTUAL_DEV || imageDev(dev)) return true;
  if (dev !== DEVFS_DEV) return false;
  if (kind !== "character-device") return true;
  if (rdev === undefined) return false;
  const major = rdev >> 32n;
  return major !== 4n && major !== 136n;
}

/**
 * The mode bits (read 4, write 2, search 1) that decide for the user: the owner's for the user's own
 * files; for root's, the group's where the file is a group's (a directory of the image) and the user is
 * in that group (`groups`: their supplementary groups' gids), else the others'.
 */
export function userBits(mode: number, dev: bigint, kind: FsFileType, rdev?: bigint, groups?: readonly number[]): number {
  if (!rootOwns(dev, kind, rdev)) return (mode >> 6) & 7;
  const gid = groupOfDev(dev);
  return gid !== null && groups?.includes(gid) ? (mode >> 3) & 7 : mode & 7;
}

/** The most groups (besides their own and `allusers`) a user may be in: the gate refuses more, and OSSys reads no more. */
export const MAX_GROUPS = 32;

/**
 * The group every signed-in user is in, given by the gate (never a guest), and the user's without a gate. Its gid
 * is apart from all OSSys makes up (0, 1000, the guest's 60000, `nogroup`) and all a gate gives (users from 1001,
 * groups from 5000); a gate keeps the name for it.
 */
export const ALL_USERS = { name: "allusers", gid: 100 } as const;

/**
 * A user's groups as the gate's cookie and the boot arguments carry them:
 * `<name>.<gid>` joined by `+`, e.g. `allusers.100+research.5001+art.5002`. Anything malformed is left out, and
 * any group past the MAX_GROUPS-th but `allusers`.
 */
export function parseGroups(text: string): { name: string; gid: number }[] {
  const out: { name: string; gid: number }[] = [];
  let counted = 0;
  for (const part of text.split("+")) {
    const m = /^([a-z][a-z0-9_-]{0,31})\.(\d{1,10})$/.exec(part);
    const gid = m ? Number(m[2]) : 0;
    if (!m || gid <= 0 || gid >= 2 ** 31 || gid === NO_GROUP || out.some((g) => g.name === m[1] || g.gid === gid)) continue;
    // (`allusers` is not counted: MAX_GROUPS others with it.)
    const all = m[1] === ALL_USERS.name && gid === ALL_USERS.gid;
    if (!all && counted === MAX_GROUPS) continue;
    out.push({ name: m[1]!, gid });
    if (!all) counted++;
  }
  return out;
}

/** The same, written. */
export function formatGroups(groups: readonly { name: string; gid: number }[]): string { return groups.map((g) => `${g.name}.${g.gid}`).join("+"); }

/** The first gid given to a group of the image's when there is no gate (the dev server, the `ossys` command). */
const FIRST_LOCAL_GID = 5000;

/**
 * The groups of OSSys's own user where no gate decides: `allusers`, and every group a directory of the image is for,
 * read from the image builder's access map (`{format, blobs: {<hash>: [groups]}}`, its text), each given a gid from
 * 5000 in the order of their names. Nothing refuses a group's files there, so the user may as well see them.
 */
export function groupsWithoutGate(accessMap: string): { name: string; gid: number }[] {
  let names: string[] = [];
  try {
    const blobs = (JSON.parse(accessMap) as { blobs?: Record<string, unknown> }).blobs ?? {};
    names = [...new Set(Object.values(blobs).flatMap((g) => (Array.isArray(g) ? g.filter((n): n is string => typeof n === "string") : [])))];
  } catch { /* no map: no groups but allusers */ }
  const others = names.filter((n) => n !== ALL_USERS.name && /^[a-z][a-z0-9_-]{0,31}$/.test(n)).sort().slice(0, MAX_GROUPS);
  return [{ ...ALL_USERS }, ...others.map((name, i) => ({ name, gid: FIRST_LOCAL_GID + i }))];
}
