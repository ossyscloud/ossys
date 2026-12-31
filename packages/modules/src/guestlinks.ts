// Links made by confined programs, known as such for as long as they last (ADR 0180). FileSwitch puts a mark before the
// target of a symbolic link a confined caller makes, naming the paths it could write then: \x01<path>\x01<path>...\x02,
// and follows it, for a program that is not confined, only as far as that. The filing system keeps the mark as part of the
// target, so it goes where the link is moved; nobody reads it back (FileSwitch takes it off), and the link's own stat shows
// it as the sticky bit. Alone, "\x01\x02" is the mark as a session's archive has it: /home and /tmp.
const START = 1;
export const GUEST_LINK_MODE = 0o1777;

/** The mark for a link made by a caller that may write these paths. (/dev's need no naming: `through` lets devices be. One with the mark's own characters in it is left out, lest it be read as others.) */
export const markOf = (files: readonly (readonly [string, boolean])[]): string => `\x01${files.filter(([p, rw]) => rw && !p.startsWith("/dev/") && !p.includes("\x01") && !p.includes("\x02")).map(([p]) => p).join("\x01")}\x02`;

/** Where the target proper begins: 0 for a link with no mark. */
const endOf = (target: string): number => (target.charCodeAt(0) === START ? target.indexOf("\x02") + 1 : 0);

/** A link's target without its mark. */
export const plainTarget = (target: string): string => { const n = endOf(target); return n ? target.slice(n) : target; };

/** The paths a marked link's maker could write, as a confined caller's reach has them; undefined for a link with no mark. */
export function madeWith(target: string): [string, boolean][] | undefined {
  const n = endOf(target);
  if (!n) return undefined;
  const paths = target.slice(1, n - 1).split("\x01").filter(Boolean);
  return (paths.length ? paths : ["/home", "/tmp"]).map((p) => [p, true]);
}
