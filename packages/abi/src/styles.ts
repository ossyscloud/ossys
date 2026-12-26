// The desktop styles: "Classic" or "Modern", the stored option desktop.style, says
// only which defaults apply: no way of working belongs to one style alone. A preset reads as the
// style has it while it is unset, and choosing a style writes none of them: one the user has set is
// kept across a change of theme, an unset one follows the theme. The user does not choose a style
// as such: a theme says which of the two it belongs to (theme.json's "style"), and Configure sets the
// style with the theme. Setting desktop.style alone still presets the style's own theme. The Wimp module and the page
// read them the same way, so the table is here (as the icon bar's layout is, in bar.ts).
import { BAR_LAYOUTS, type BAR_LAYOUT } from "./bar.ts";

/**
 * What choosing each style sets: its own theme, and nothing else (setting desktop.style alone
 * brings the style's theme).
 */
export const STYLES: Record<string, Record<string, string>> = {
  Classic: { "desktop.theme": "Classic" },
  Modern: { "desktop.theme": "Modern" },
};
/**
 * What the presets read as while unset, by style: tabs, workspaces, where iconised windows go, window shadows, and
 * the Filer's view options (the Filer decides the same way, view.c). Choosing a style writes none
 * of them, so one the user has set is kept in every style and an unset one follows the theme (the
 * icon bar's layout, BAR_LAYOUTS, is the same). Configure's Default asks for these as "style.<option>".
 */
export const STYLE_DEFAULTS: Record<string, Record<string, string>> = {
  Classic: { "windows.tabs": "off", "desktop.workspaces": "1", "windows.iconise-to": "pinboard", "filer.open": "window", "filer.toolbar": "off", "filer.status": "off", "filer.thumbnails": "off", "filer.open-icons": "off", "desktop.window-shadows": "off" },
  Modern: { "windows.tabs": "on", "desktop.workspaces": "4", "windows.iconise-to": "task list", "filer.open": "replace", "filer.toolbar": "on", "filer.status": "on", "filer.thumbnails": "on", "filer.open-icons": "on", "desktop.window-shadows": "on" },
};
/** The style an option value means: anything but "Modern" is Classic (the default). */
export const styleOf = (value: string): "Classic" | "Modern" => (value === "Modern" ? "Modern" : "Classic");
/** Whether windows can share a frame as tabs: as windows.tabs says ("on" or "off"), in either style; unset, as the style has it (Modern on, Classic off). */
export const tabsOn = (style: string, tabs: string): boolean => tabs === "on" || (tabs !== "off" && styleOf(style) === "Modern");
/**
 * Whether windows have shadows (the theme's --window-shadow) while shown: as desktop.window-shadows says ("on" or "off"),
 * in either style; unset, as the style has it (Modern on; Classic off, which keeps only Classic's drop edge, --window-edge).
 */
export const shadowsOn = (style: string, shadows: string): boolean => shadows === "on" || (shadows !== "off" && STYLE_DEFAULTS[styleOf(style)]!["desktop.window-shadows"] === "on");
/** The most workspaces there can be. */
export const MAX_WORKSPACES = 9;
/**
 * A preset as it reads when unset or not understood: how many workspaces
 * (1 to 9), where an iconised window goes ("pinboard" or "task list"), what is on the icon bar.
 */
export function presetOf(name: "desktop.workspaces" | "windows.iconise-to" | typeof BAR_LAYOUT, style: string, value: string): string {
  if (name === "desktop.workspaces") {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= MAX_WORKSPACES ? String(n) : STYLE_DEFAULTS[styleOf(style)]![name]!;
  }
  if (name === "windows.iconise-to") return value === "pinboard" || value === "task list" ? value : STYLE_DEFAULTS[styleOf(style)]![name]!;
  return value || BAR_LAYOUTS[styleOf(style)];
}
