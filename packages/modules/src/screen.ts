// What the Wimp module tells the screen beyond the kernel's DisplayCommand (desktop 0.29.0): kept here, beside the
// module that sends it, so that the kernel is not touched for the screen's protocol. The page takes either.
// Copyright (c) 2026, the OSSys authors. BSD-3-Clause.
import type { DisplayCommand, DisplayEvent, FormControl } from "@ossys/kernel";

/**
 * Where a piece of a terminal window's input came from (ADR 0183): the user's typing (a keyboard, an on-screen one, the phone's row
 * of keys), the user's pasting, or anything else: text a program typed (type-text), what the terminal answers to a program's codes.
 */
export type InputOrigin = "typed" | "pasted" | "other";

/** What the page tells the Wimp module beyond the kernel's DisplayEvent. */
export type ScreenEvent =
  | Exclude<DisplayEvent, { type: "terminal-input" }>
  | (Extract<DisplayEvent, { type: "terminal-input" }> & { origin?: InputOrigin })
  /** The user's answer to a question (consent.wit), or that the page could not ask it. */
  | { type: "consent-answer"; id: number; yes: boolean; also: boolean; chosen?: boolean[] }
  /** The text of the window the user pointed at and let be given (consent.wit, `point`), or null. */
  | { type: "consent-window"; id: number; window: { title: string; program: string; text: string; cut: boolean; picture?: Uint8Array } | null }
  /** The end of a terminal window's text, as asked by terminal-text (shown-text). */
  | { type: "terminal-text"; request: number; text: string }
  /** The room windows have (windows.wit, `room`), as asked by window-room. */
  | { type: "window-room"; ask: number; width: number; height: number; phone: boolean; seen: boolean }
  /** Whether what is in a field was put there otherwise than by typing (was-pasted). Sent before the form-changed it goes with. */
  | { type: "field-pasted"; id: number; name: string; pasted: boolean }
  /** Which application a window is, asked where a finger may have its choice of it remembered (the page's gestures.ts): answered by window-app. */
  | { type: "window-app"; id: number };

type MenuShow = Extract<DisplayCommand, { type: "menu-show" }>;

export type ScreenCommand =
  | DisplayCommand
  /** A press in a canvas's contents brings it to the front, or (false) leaves it where it is in the stack (set-click-raise). */
  | { type: "window-click-raise"; id: number; raise: boolean }
  /** A popup stacked with window `parent`, directly above it (set-pane-of; 0: above every window again). */
  | { type: "window-pane"; id: number; parent: number }
  /** A canvas drawn `density` of its own pixels to each of the desktop's (set-density, desktop 0.32.0): shown that much finer. */
  | { type: "window-density"; id: number; density: number }
  /** A canvas whose owner takes the desktop's keys while it has the keyboard (set-capture-keys, desktop 0.38.0, ADR 0125). */
  | { type: "window-keys"; id: number; capture: boolean }
  /** A canvas whose contents fill the screen while it has the keyboard, or no longer (set-full-screen, desktop 0.43.0, ADR 0172). */
  | { type: "window-full-screen"; id: number; on: boolean }
  /** A canvas shown scaled to fit its window (set-fit, desktop 0.33.0). */
  | { type: "window-fit"; id: number; fit: boolean }
  /** A fitted canvas shown as `width` to `height` whatever its pixels' shape (0 by 0: its own), smoothed or sharp; with a shape, window-size sizes the canvas alone (set-fit-shape, desktop 0.40.0, ADR 0154). */
  | { type: "window-fit-shape"; id: number; width: number; height: number; smooth: boolean }
  /**
   * A document window's editor (edit-in-document, desktop 0.41.0): a text area in place of the element whose id is `at`,
   * holding `text`, coloured as `language`; `at` "" takes it away. The page answers as for a text window (text-changed,
   * text-selection, key) and takes text-select and text-insert for it.
   */
  | { type: "document-editor"; id: number; at: string; text: string; language: string }
  /** Which of its furniture a canvas shows (set-furniture, desktop 0.35.0): the rest is hidden. */
  | { type: "window-furniture"; id: number; furniture: { title: boolean; back: boolean; close: boolean; toggle: boolean; vertical: boolean; horizontal: boolean; resize: boolean } }
  /**
   * A notification (notify, desktop 0.36.0): from the task named, its texts plain text; urgency 0 to 2, timeout in ms (0: the
   * page's). `program`: the sender's program (its script, for an interpreter's); `system`: it is the system image's (under
   * /bin, /usr, /sbin, /lib or /apps, where nothing is mounted), so that the page can tell a system's notice from one that
   * borrows a system name (the Wimp 0.40.4).
   */
  | { type: "notify"; from: string; summary: string; body: string; urgency: number; timeout: number; program: string; system: boolean }
  /**
   * Whose a window is (ADR 0135), for the mark the page draws on its frame: the kernel's name for the owner's task (a
   * module's title), the label of the personality it is confined to ("" for none), whether it is the system's (a module,
   * or a program a grant covers in the system image, by the kernel's record of what it loaded), whether it asks a
   * secret (a field that shows nothing of what is typed), and `who`, the Wimp's number for the owner (menu-from's).
   */
  | { type: "window-owner"; id: number; task: string; personality: string; confined: boolean; system: boolean; secret: boolean; who: number }
  /** The application a window is, an X window's being its client's, as asked by window-app: "" for one that has no name but a file's. */
  | { type: "window-app"; id: number; app: string }
  /** A row of controls along the bottom of a window (set-bottom-bar, desktop 0.45.0). */
  | { type: "window-bottom-bar"; id: number; controls: FormControl[] }
  /** The end of a terminal window's text is asked for, at most so many characters (shown-text, desktop 0.47.0). */
  | { type: "terminal-text"; id: number; request: number; most: number }
  /** A question of the page's own (consent.wit, ADR 0171): what it is about, what else its yes is to cover (ask-lasting), and whether its asker's window has the keyboard, else the page takes it from the window that has. */
  | { type: "consent-ask"; id: number; task: string; kind: string; details: [string, string][]; also: boolean; covers?: string; pictures?: Uint8Array[]; items?: { kind: string; details: [string, string][] }[]; keyboard: boolean }
  | { type: "consent-withdraw"; id: number }
  /** The user is asked to point at a window (consent.wit, `point`): never one of `own`, the asker's. */
  | { type: "consent-point"; id: number; task: string; to: string; most: number; own: number[]; sight?: string }
  /** A window's frame put at a place, in a size, without the keyboard (windows.wit, `place`, ADR 0175); and what room there is, which the page answers. */
  | { type: "window-place"; id: number; x: number; y: number; width: number; height: number }
  | { type: "window-room"; ask: number }
  /** Another profile is in use (ADR 0182; "" is Main): its options, those that differ ("": unset), kept with its name in one write. */
  | { type: "profile"; profile: string; values: [string, string][] }
  /** Who asked for the menu that the next menu-show or menu-show-at shows (ADR 0135). */
  | { type: "menu-from"; who: number }
  /** The keyboard to a window that a press does not raise (its focus), without bringing it forward. */
  | { type: "window-act"; id: number; act: "keyboard" }
  /** A menu with its top left here, in the desktop's pixels from the top left of the room windows have (show-menu-at). */
  | (Omit<MenuShow, "type"> & { type: "menu-show-at"; x: number; y: number });
