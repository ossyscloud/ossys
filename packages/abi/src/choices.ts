// The user's Choices: which options are stored, and which file of $CHOICES keeps each.
//
// Stored options are kept in the browser (localStorage, the first screen's copy) and, once /home is the user's own
// storage, in two files of the directory $CHOICES names (/home/!Boot/Choices unless /home/!Boot's scripts say
// otherwise), which the Filer reads and writes: Boot.json, the few the system needs without a desktop, applied once
// /home/!Boot/!Boot has run; Desktop.json, every other, applied once /home/!Boot/!Run has run. The Wimp gives both
// as the read-only option CHOICES_OPTION (JSON: {"boot": {...}, "desktop": {...}}), so the split is made here alone.

/** The read-only option that gives every stored option, as the two files hold them. */
export const CHOICES_OPTION = "system.choices";

/** The read-only option that names, a line each, the stored options changed since the Filer last wrote the Choices files
 * (the page keeps the set in localStorage, UNSAVED_KEY, and hands it over in the boot hello under this name; the Wimp keeps
 * it current). At a connection the Filer applies the files but for these, whose stored value is newer, then writes them. */
export const UNSAVED_OPTION = "system.choices-unsaved";

/** Not an option to keep: the Filer sets it to the parts of the system.choices text ("boot", "desktop") whose files now hold
 * what was changed here; the Wimp takes out of the unsaved set each name whose value now is the one written (one changed since stays), and tells the page
 * those names under the same name. */
export const SAVED_OPTION = "system.choices-saved";

/** Where the page keeps the unsaved set (a JSON list of names) between sessions. */
export const UNSAVED_KEY = "ossys-choices-unsaved";

/** The names of `unsaved` that `written` (system.choices as written, a file that was not left out) holds with the value they have now. */
export function savedOf(unsaved: Iterable<string>, written: string, now: (name: string) => string): string[] {
  let files: { boot?: Record<string, unknown>; desktop?: Record<string, unknown> };
  try { files = JSON.parse(written) as typeof files; } catch { return []; }
  if (!files || typeof files !== "object") return [];
  const held = (name: string) => { const file = files[choicesFileOf(name)], v = file?.[name]; return typeof v === "string" ? v : file ? "" : null; };
  return [...unsaved].filter((name) => held(name) === now(name));
}

/** Options kept in Boot.json: the time zone, the network's settings, the further folders, the personalities turned off,
 * the suspended sessions' (what a start offers is decided before Desktop.json is read). Every other goes to Desktop.json. */
export const BOOT_PREFIXES = ["time.", "network.", "storage.", "personalities.", "sessions."] as const;

/** Names that are never stored, and that no program may set (the Wimp refuses them): what modules and the page say
 * (system.*, theme.*), what reads differently (style.*, stored.*), and what the Wimp keeps for the moment. */
const UNSTORED_PREFIXES = ["system.", "theme.", "style.", "stored."];
const UNSTORED = new Set(["desktop.starting", "iconbar.editing", "document.framing", "display.density"]);

/** Whether an option of this name is one that is stored (and may be set by a program). */
export function isStoredOption(name: string): boolean {
  return name !== "" && !UNSTORED.has(name) && !UNSTORED_PREFIXES.some((p) => name.startsWith(p));
}

/** Which file of $CHOICES keeps an option. */
export function choicesFileOf(name: string): "boot" | "desktop" {
  return BOOT_PREFIXES.some((p) => name.startsWith(p)) ? "boot" : "desktop";
}

/** The stored options, as the two files hold them (in name order, so a file is written again only when an option changed). */
export function choicesOf(options: Iterable<[string, string]>): { boot: Record<string, string>; desktop: Record<string, string> } {
  const out = { boot: {} as Record<string, string>, desktop: {} as Record<string, string> };
  for (const [name, value] of [...options].filter(([n]) => isStoredOption(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out[choicesFileOf(name)][name] = value;
  return out;
}
