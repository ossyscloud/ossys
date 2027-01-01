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

// Profiles (ADR 0182): several sets of the options below for one user, over the same /home. The set used until one is made is
// Main, kept in Desktop.json with every option that no profile holds; each other is a directory of /home/!Boot/Profiles, its
// options in Profile.json there. Which one this browser uses is an entry of its stored options (PROFILE_OPTION), so that it
// and the options change in one write.

/** The read-only option that says which profile is in use: its directory's name, "" for Main. */
export const PROFILE_OPTION = "system.profile";

/** The read-only option that gives every option a profile holds, as stored now ("" for one never set), as JSON. */
export const PROFILE_OPTIONS_OPTION = "system.profile-options";

/** Not an option to keep: the Filer alone sets it, to change the profile in use (`profileUseOf`). */
export const PROFILE_USE_OPTION = "system.profile-use";

/** The read-only option that says what kind of device this is: "phone", "tablet" or "computer". A profile notes the one it was made on. */
export const DEVICE_OPTION = "system.device";

/**
 * The options a profile holds: how things look, their sizes and their arrangement. Every other is the user's, the same in
 * every profile, and so is any not named here: one of an application outside the base, or one made later. Never one that
 * gives a permission or belongs to an account, the network, storage, a personality or a session.
 */
export const PROFILE_OPTIONS: readonly string[] = Object.entries({
  apps: "resident",
  browse: "text-size",
  clock: "hours seconds style",
  cpumon: "background card card-colour load memory memory-colour processor span view",
  desktop: "ask-leaving glass-titles iconset kind-colours large-furniture style theme window-shadows workspaces",
  display: "scale",
  edit: "line-numbers",
  filer: "display hidden icon-size open open-icons resize reverse single-click small-icon-size sort status thumbnail-size thumbnails toolbar",
  fonts: "desktop",
  help: "tools",
  iconbar: "background background-custom height icon-size layout names spacing transparency",
  mouse: "pointer submenus",
  pinboard: "backdrop colour iconise-to picture picture-mode pins",
  sound: "beep mute volume",
  tasklist: "all colour colour-custom combine flat gap grey-iconised icons-only max-width",
  terminal: "background bell colours cursor cursor-blink font-size foreground scrollback",
  windows: "auto-scrollbars focus-colour iconise iconise-to switch-key tabs textures",
}).flatMap(([of, names]) => names.split(" ").map((n) => `${of}.${n}`));
const IN_PROFILE = new Set(PROFILE_OPTIONS);

/** Whether a profile holds an option of this name. */
export const isProfileOption = (name: string): boolean => IN_PROFILE.has(name);

/**
 * A change of profile as the Filer asks for it (JSON): the `profile` to be in use and its `options`, each that it does not
 * name being unset. `dropped`: what was changed here in the profile left and not written goes with it (it was deleted);
 * otherwise the change is not made while there is any. Null if it is not one.
 */
export function profileUseOf(text: string): { profile: string; options: Map<string, string>; dropped: boolean } | null {
  let said: { profile?: unknown; options?: Record<string, unknown>; dropped?: unknown };
  try { said = JSON.parse(text) as typeof said; } catch { return null; }
  if (!said || typeof said !== "object" || typeof said.profile !== "string" || !/^[a-z0-9-]{0,40}$/.test(said.profile) || !said.options || typeof said.options !== "object") return null;
  const given = said.options;
  return { profile: said.profile, dropped: said.dropped === true, options: new Map(PROFILE_OPTIONS.map((n) => { const v = Object.hasOwn(given, n) ? given[n] : ""; return [n, typeof v === "string" ? v : ""]; })) };
}

/** The names of `unsaved` that `written` (system.choices as written, a file that was not left out) holds with the value they have now. */
export function savedOf(unsaved: Iterable<string>, written: string, now: (name: string) => string, inProfile = false): string[] {
  let files: { boot?: Record<string, unknown>; desktop?: Record<string, unknown>; profile?: Record<string, unknown> };
  try { files = JSON.parse(written) as typeof files; } catch { return []; }
  if (!files || typeof files !== "object") return [];
  const held = (name: string) => { const file = files[choicesFileOf(name, inProfile)], v = file?.[name]; return typeof v === "string" ? v : file ? "" : null; };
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

/** Which file keeps an option: one of $CHOICES or, while a profile other than Main is in use, that profile's. */
export function choicesFileOf(name: string, inProfile = false): "boot" | "desktop" | "profile" {
  return BOOT_PREFIXES.some((p) => name.startsWith(p)) ? "boot" : inProfile && isProfileOption(name) ? "profile" : "desktop";
}

/** The stored options, as the two files hold them (in name order, so a file is written again only when an option changed); while
 * a profile other than Main is in use, also as its file does, every option it holds named. */
export function choicesOf(options: Iterable<[string, string]>, inProfile = false): { boot: Record<string, string>; desktop: Record<string, string>; profile?: Record<string, string> } {
  const out = { boot: {} as Record<string, string>, desktop: {} as Record<string, string>, profile: Object.fromEntries(inProfile ? PROFILE_OPTIONS.map((n) => [n, ""]) : []) as Record<string, string> };
  for (const [name, value] of [...options].filter(([n]) => isStoredOption(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out[choicesFileOf(name, inProfile)][name] = value;
  return inProfile ? out : { boot: out.boot, desktop: out.desktop };
}
