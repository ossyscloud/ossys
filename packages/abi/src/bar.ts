// The icon bar's layout: one ordered list of applications, kept as the stored
// option "iconbar.layout". The Wimp module, the Services module and the page all read it the
// same way, so the reading is here.
//
// The option holds entries one to a line, with a line "|" between those on the left of the bar
// and those on the right. An entry is an application's directory ("/apps/!Terminal"), or that
// and ":<name>" for one icon of an application with several ("/apps/!Filer:Files"). Such an
// icon may carry a directory for its program after "=" ("/apps/!Filer:Home=/home": what that
// Filer icon opens); the entry's key, what names the icon, is what comes before it (barKey). The
// system's own icon, at the far right, is not in the list: it cannot be moved or removed.

/** The option's name, and the line between the left side and the right. */
export const BAR_LAYOUT = "iconbar.layout";
export const BAR_DIVIDER = "|";
/** The most entries a layout holds. */
export const BAR_MOST = 64;

export interface BarLayout { left: string[]; right: string[] }

/** What each desktop style has on the bar until the user changes it. */
export const BAR_LAYOUTS: Record<"Classic" | "Modern", string> = {
  Classic: "/apps/!Filer:Files\n/apps/Utilities/!Apps\n/apps/!Terminal\n|\n/apps/Utilities/!Volume",
  Modern: "/apps/!Filer:Files\n/apps/Utilities/!Apps\n/apps/!Terminal\n/apps/Utilities/!TaskList\n|\n/apps/Utilities/!Pager\n/apps/Utilities/!Clipboard\n/apps/Utilities/!Volume",
};

/**
 * Entries a layout stored earlier may hold, read as what stands for them now. Apps was one of the
 * Filer's icons until 1 Dec 2026, and is an application of its own since (whose !Run runs the
 * Filer for /apps). (An Apps icon given a directory of its own, "/apps/!Filer:Apps=/x", stays one
 * of the Filer's icons, opening that directory.) On 5 Dec 2026 Apps, CPU, Pager, Storage, Tasks
 * and TaskList moved from the top of /apps into /apps/Utilities; on 1 Jan 2027 CPU
 * became Usage. Pins on the pinboard are read so too. Configure's iconbar.py and the
 * Filer's ops.c (bar_renamed) read them the same way, and the Filer stores the layout in the new
 * form whenever it writes it.
 */
export const BAR_RENAMED: Record<string, string> = {
  "/apps/!Filer:Apps": "/apps/Utilities/!Apps",
  "/apps/!Apps": "/apps/Utilities/!Apps",
  "/apps/!CPU": "/apps/Utilities/!Usage",
  "/apps/Utilities/!CPU": "/apps/Utilities/!Usage",
  "/apps/!Pager": "/apps/Utilities/!Pager",
  "/apps/!Storage": "/apps/Utilities/!Storage",
  "/apps/!Tasks": "/apps/Utilities/!Tasks",
  "/apps/!TaskList": "/apps/Utilities/!TaskList",
};
/**
 * Entries a layout stored earlier may hold for applications that are gone, read as nothing: Host, whose work went to
 * Configure ▸ Storage and the Filer's Upload and Download on 5 Dec 2026.
 */
export const BAR_GONE: ReadonlySet<string> = new Set(["/apps/!Host"]);

/** An entry's key, which names its icon: the entry without the directory after "=" that one icon of several may carry. */
export function barKey(entry: string): string {
  const eq = entry.indexOf("=");
  if (eq < 0) return entry;
  const head = entry.slice(0, eq);
  return head.slice(head.lastIndexOf("/") + 1).includes(":") ? head : entry;
}

/** The directory an entry carries for its icon's program ("" if none: the program has its own default). */
export const barPath = (entry: string): string => entry.slice(barKey(entry).length + 1);

/** A layout from the option's text: whole paths only, each key once, the first divider the one that counts. */
export function parseBarLayout(text: string): BarLayout {
  const layout: BarLayout = { left: [], right: [] };
  const seen = new Set<string>();
  let side = layout.left;
  for (const line of text.split("\n").map((l) => BAR_RENAMED[l.trim()] ?? l.trim())) {
    if (line === BAR_DIVIDER) { side = layout.right; continue; }
    if (!line.startsWith("/") || BAR_GONE.has(barKey(line)) || seen.has(barKey(line)) || seen.size >= BAR_MOST) continue;
    seen.add(barKey(line));
    side.push(line);
  }
  return layout;
}

/** The option's text for a layout. (Never empty: a bar with nothing on it is the divider alone.) */
export const formatBarLayout = (layout: BarLayout): string => [...layout.left, BAR_DIVIDER, ...layout.right].join("\n");

/** The task an entry names: "/apps/!Edit" is the task Edit. "" for one icon of several, or for what is not an application. */
export function barTask(entry: string): string {
  const key = barKey(entry), leaf = key.slice(key.lastIndexOf("/") + 1);
  return leaf.startsWith("!") && !leaf.includes(":") ? leaf.slice(1) : "";
}

/**
 * The entries of a program's icons, by their names: the application's directory, and ":<name>"
 * after it for one icon of several, or for an application's one icon named other than the
 * application ("/apps/!Filer:Files": since 1 Dec 2026 its only icon, Apps being /apps/Utilities/!Apps).
 */
export function barEntries(program: string, names: string[]): string[] {
  const dir = program.slice(0, program.lastIndexOf("/"));
  const leaf = dir.slice(dir.lastIndexOf("/") + 1), isApp = leaf.startsWith("!");
  const app = isApp ? dir : program;
  return names.map((name) => (names.length > 1 || (isApp && name !== leaf.slice(1)) ? `${app}:${name}` : app));
}

/** Where an icon goes on the bar: the layout entry it stands for (shown only where the layout lists it), or the task that made it (placed where the layout lists its application). */
export interface BarPlace { entry?: string; task?: string }
/** The pseudo-option the Wimp sends the screen ("on" or "") to say whether the bar may be edited in place. */
export const BAR_EDITING = "iconbar.editing";
