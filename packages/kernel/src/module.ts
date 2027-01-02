// What a module is, from the kernel's point of view.
import type { Client, FsStat, ImplMap, InterfaceMap, KernelExitStatus, MaybePromise, ModuleStart, Result } from "@ossys/abi";
import type { Fifo } from "./pipe.ts";

/** Shipped by every module, whatever it is written in. */
export interface ModuleManifest {
  /** e.g. "FileSwitch". Unique among loaded modules, compared without regard to case. */
  title: string;
  version: string;
  kind: "wasm" | "js" | "python";
  /** Path in the image. */
  entry: string;
  /** Interfaces implemented, as full ids, e.g. "ossys:fs/filesystem@0.2.1". */
  exports: string[];
  /** Interfaces needed. Checked at load (RMEnsure), and the only ones `lookup` will grant. */
  imports: string[];
  /** Interfaces it uses if they are there: `lookup` grants them, but a module may load without them. */
  optional?: string[];
  /**
   * Exports a process may look up only if it has been granted them (lookup
   * grants): privileged interfaces, such as the window list. Every other interface is
   * in the default set that any process may look up.
   */
  grantOnly?: string[];
  /**
   * *commands this module provides. A `trusted` one runs only for the
   * Supervisor's prompt, a module, or a process whose program is granted the services
   * administration interface: a power over other programs, such as granting or loading.
   */
  commands?: { name: string; syntax: string; help: string; trusted?: boolean }[];
  /** Event topics it subscribes to. */
  events?: string[];
  /**
   * Where it runs: in the kernel's worker, or in one of its own, where a fault or
   * an endless loop in it stops nothing else. It exports and imports the same either way; in a
   * worker of its own it has of the host only `cpus`, and no named pipes to give.
   */
  isolation: "kernel" | "worker";
  /** It is given the kernel's hooks for suspended sessions (`ModuleContext.checkpoint`; in the kernel's worker only). */
  checkpoint?: boolean;
}

/** Where a *command writes its output. */
export interface CommandOutput {
  write(text: string): Promise<void>;
}

/** The system console as the host (the page) provides it. Only the Console module uses this. */
export interface ConsolePort {
  write(bytes: Uint8Array): void;
  /** Set by the Console module to receive what the user types. */
  onInput: ((bytes: Uint8Array) => void) | null;
  /** The size of the screen, in characters. */
  rows: number;
  cols: number;
  /** Set by the Console module to hear that the size has changed. */
  onResize: (() => void) | null;
}

/** What the Wimp module tells the screen to do. */
export type DisplayCommand =
  /** Shows the desktop, or (false) the system console. */
  | { type: "show"; desktop: boolean }
  /** `lazy`: not shown until something is written to it. */
  | { type: "window-open"; id: number; title: string; kind: "terminal"; cols: number; rows: number; lazy?: boolean; /** A suspended session's window made again: the window it was, and its screen as the page kept it. */ was?: number; screen?: string }
  | { type: "window-open"; id: number; title: string; kind: "box"; message: string; field: string | null; buttons: string[] }
  /** Whether closing the window is asked of its owner (window-close-request) rather than done. */
  | { type: "window-ask"; id: number; ask: boolean }
  /** Whether the menu button on the window's close icon is told to its owner (window-close-menu); otherwise it does nothing. */
  | { type: "window-menu-close"; id: number; tell: boolean }
  | { type: "window-open"; id: number; title: string; kind: "icons" | "text" | "table" | "document" }
  /** (Made with create-canvas-with: `managed`, it hears where it is moved to; `x`, `y` where its contents go; a `popup`; `transient`, the window it belongs to.) */
  | { type: "window-open"; id: number; title: string; kind: "canvas"; width: number; height: number; managed?: boolean; x?: number; y?: number; popup?: boolean; transient?: number }
  /** A canvas made with create-canvas-with: put its contents here (desktop pixels); bring it to the front without the keyboard; a pointer grab held or let go. */
  | { type: "window-position"; id: number; x: number; y: number }
  | { type: "window-raise"; id: number }
  | { type: "pointer-grab"; id: number; on: boolean }
  /** (`layout`: a form of placed controls, create-form-with; `editing`, its edit mode, with the grid to snap to.) */
  | { type: "window-open"; id: number; title: string; kind: "form"; controls: FormControl[]; layout?: FormLayout; x?: number; y?: number; beside?: number }
  | { type: "window-controls"; id: number; controls: FormControl[]; layout?: FormLayout }
  | { type: "form-edit"; id: number; on: boolean; grid: number }
  /** Some of a form's controls changed in place, by name, the rest untouched (desktop 0.23.0). */
  | { type: "form-update"; id: number; controls: FormControl[] }
  /** A row of controls along the top of any window (none: take it away); a line of text along its bottom. */
  | { type: "window-toolbar"; id: number; controls: FormControl[] }
  | { type: "window-status"; id: number; text: string }
  /** In a document window: HTML to clean and show (links made whole against `base`; `at` is "", "#anchor" or pixels down). */
  | { type: "document-set"; id: number; html: string; base: string; at: string }
  /** In a document window: a site to frame (http: or https: only). */
  | { type: "document-frame"; id: number; url: string }
  /** In a document window: find text after (or before) the selection; answered by document-found with the same `request`. */
  | { type: "document-find"; id: number; request: number; text: string; matchCase: boolean; backwards: boolean }
  /** Open an http(s) address in a new browser tab: at once if `gesture` (the owner was just acted on by the user and the page agrees), else after asking. */
  | { type: "open-url"; url: string; gesture: boolean }
  /** For HostFS: open the browser's chooser for `what` (choose-from-host) for `owner`, at once if `gesture`, else after asking; and a file closed in /host/downloads, HostFS's download `token`, to be saved (at once if `gesture`). */
  | { type: "host-choose"; owner: number; what: string; gesture: boolean }
  | { type: "download"; token: number; name: string; gesture: boolean }
  /** A stored option changed (or, at the start, was read back). */
  /** (Also "iconbar.editing", which is not stored: "on" while the icon bar may be edited in place; and
      "system.graphics" and "system.power" "probe" and "system.update" "check", not stored either: the page answers with a "system" event.) */
  | { type: "option"; name: string; value: string }
  /** Drawing commands for a canvas window, one to a line. */
  | { type: "window-draw"; id: number; commands: string }
  /** The desktop backdrop becomes a place for icons, known as window `id`. */
  | { type: "pinboard"; id: number }
  | { type: "window-layout"; id: number; layout: "large" | "small" | "full" }
  /** The rows a table window shows. */
  | { type: "window-rows"; id: number; rows: { label: string; value: string; bar: number; heading: boolean; extra: string }[] }
  /** Pictures for the sprite pool, by name (SVG or PNG), each replacing the one of its name.
      `system` marks the system's set, pooled at boot, which goes first of all whenever it comes. */
  | { type: "sprites"; sprites: { name: string; type: string; bytes: Uint8Array }[]; system?: boolean }
  /** A file a program hands the screen, which cannot read it: a piece of `path` in the set `what` ("theme", "backdrop"); the set is whole when `more` is false. */
  | { type: "supply"; what: string; path: string; bytes: Uint8Array; more: boolean }
  /** The session is over: show that OSSys has shut down, or start it afresh. */
  | { type: "power"; restart: boolean; logOut?: boolean }
  /** A canvas shows a pixel surface: the one process `owner` posted as `token` (0: none). The host puts the buffer in, as `buffer`, on its way to the screen. */
  | { type: "surface-attach"; id: number; owner: number; token: number; buffer?: SharedArrayBuffer | null; /** A thawed process's: its worker posts the buffer as it starts, so the host waits for it. */ later?: true }
  /** A canvas's raw input, on or off, and whether text is wanted; its pointer's shape (a CSS cursor name) or picture (RGBA); pointer lock asked for or given up. */
  | { type: "window-input"; id: number; raw: boolean; text: boolean }
  | { type: "window-pointer"; id: number; shape: string }
  | { type: "window-pointer-image"; id: number; width: number; height: number; rgba: Uint8Array; hotX: number; hotY: number }
  | { type: "pointer-lock"; id: number; on: boolean }
  | { type: "window-open"; id: number; title: string; kind: "save"; name: string; sprite: string }
  /** The text a text window holds. */
  | { type: "window-text"; id: number; text: string }
  /** The icons an icons window shows. */
  | { type: "window-items"; id: number; items: { name: string; sprite: string; data: string; detail: string; x: number; y: number }[] }
  /** A menu, where the menu button was last pressed. */
  | { type: "menu-show"; title: string; entries: { text: string; info: string[]; parent: number; disabled: boolean; field: string | null; ticked: boolean; keys: string; separator: boolean }[] }
  /** Selects every item of an icons window (or all the text of a terminal), or none. */
  | { type: "window-select"; id: number; all: boolean }
  | { type: "window-title"; id: number; title: string }
  | { type: "window-mark"; id: number; mark: string }
  /** The window keeps its size: no adjust size or toggle size icons, no scroll bars. */
  | { type: "window-fixed"; id: number; fixed: boolean }
  /** Put window `id` into the frame of window `with` as a tab, in front. The page may refuse (a window it cannot group). */
  | { type: "window-group"; id: number; with: number }
  /** A canvas window is to be this size. */
  | { type: "window-size"; id: number; width: number; height: number }
  /** A canvas has a work area this size (desktop 0.25.0; 0 by 0: none). */
  | { type: "window-extent"; id: number; width: number; height: number; surface?: boolean }
  /** A canvas's work area scrolled by its owner, and a drag out of a canvas with this picture (desktop 0.28.0). */
  | { type: "window-scroll"; id: number; x: number; y: number }
  | { type: "canvas-drag"; id: number; width: number; height: number; rgba: Uint8Array; name: string }
  /** Draw this picture and send back its pixels (as `rasterised`, with the same `request`). 0 by 0: at its own size. */
  | { type: "rasterise"; request: number; picture: { type: string; bytes: Uint8Array }; width: number; height: number }
  /** What the clipboard now holds (a program set it). */
  | { type: "clipboard"; text: string }
  | { type: "window-close"; id: number }
  /** On the icon bar: for the layout entry `entry` (shown only where the layout lists it), or made by the task `task` (placed where the layout lists its application). */
  | { type: "icon-add"; id: number; name: string; sprite: string; side: "left" | "right" | "far-right"; entry?: string; task?: string; kept?: boolean }
  | { type: "icon-remove"; id: number }
  | { type: "icon-name"; id: number; name: string }
  | { type: "icon-status"; id: number; text: string }
  /** An applet on the icon bar: a drawing area `width` pixels wide (0: the room left), as high as the bar. */
  | { type: "applet-add"; id: number; name: string; width: number; side: "left" | "right" | "far-right"; entry?: string; task?: string; kept?: boolean }
  | { type: "applet-width"; id: number; width: number }
  | { type: "applet-wheel"; id: number; on: boolean }
  | { type: "window-wheel"; id: number; on: boolean }
  /** What an applet shows: drawing commands as a canvas takes, over the bar's background. */
  | { type: "applet-draw"; id: number; commands: string }
  /** For the window list: bring a window to the front with the keyboard (restored, its workspace shown), iconise its frame, restore it, or close it as its close tool does. */
  | { type: "window-act"; id: number; act: "raise" | "iconise" | "restore" | "close" }
  /** Move a window's frame to a workspace (-1: every workspace); show a workspace. */
  | { type: "window-workspace"; id: number; workspace: number }
  | { type: "workspace-show"; workspace: number }
  /** For the page's window switcher: the task each window is (as the window list names it) and a sprite to stand for it. */
  | { type: "window-tasks"; tasks: { id: number; task: string; sprite: string }[] }
  /**
   * A frozen program's window or icon-bar icon made again at a resume: `page` is what the page gave of it
   * at the suspend (what it had been told, in order, and what its elements held), from which it is made as it was.
   */
  | { type: "window-thawed" | "icon-thawed"; id: number; page: unknown }
  /** Where an iconised window goes: to the pinboard, or (while a task list shows them) off the screen with no icon. */
  | { type: "iconise-to"; where: "pinboard" | "task list" }
  /** In a text window: select these characters (or put the caret there), or set wrapping. */
  | { type: "text-select"; id: number; start: number; end: number }
  | { type: "text-wrap"; id: number; wrap: boolean }
  /** In a text window: type this over the selection; undo or redo; change how the text looks. */
  /** Interactive help: whether anyone wants to hear what is under the pointer; a window's own help text. */
  | { type: "help-watch"; on: boolean }
  | { type: "window-help"; id: number; text: string }
  /** Type this into whatever the user was last typing in. */
  | { type: "type-text"; text: string }
  | { type: "text-insert"; id: number; text: string }
  | { type: "text-undo"; id: number; redo: boolean }
  | { type: "text-style"; id: number; font: string; size: number; invert: boolean }
  | { type: "text-view"; id: number; numbers: boolean; language: string }
  /** How the terminal in a window looks and behaves; text for it to take as pasted; forget its scrollback. */
  /** (`keep`: the window keeps its size and the terminal has more or fewer characters; otherwise the other way about.) */
  | { type: "terminal-style"; id: number; style: TerminalStyle; keep: boolean }
  | { type: "terminal-paste"; id: number; text: string }
  | { type: "terminal-clear"; id: number }
  /** Bytes for the terminal in a window. */
  | { type: "terminal-output"; id: number; bytes: Uint8Array };

/** How a terminal window looks and behaves (the wimp interface's terminal-style). */
export interface TerminalStyle { fontSize: number; foreground: string; background: string; palette: string[]; scrollback: number; cursor: "block" | "underline" | "bar"; blink: boolean; bell: boolean }

/** One control of a form window. */
export interface FormControl { kind: "heading" | "label" | "tick" | "radio" | "number" | "choice" | "field" | "button" | "display" | "label-box" | "sprite" | "slider"; name: string; label: string; value: string; options: string[]; place?: { x: number; y: number; width: number; height: number; nextTo: boolean; group: string; help: string; allow?: string; most?: number } }
/** How a form of placed controls is set out (the wimp interface's form-options). */
export interface FormLayout { absolute: boolean; width: number; height: number; closable: boolean }

/** What the screen tells the Wimp module the user did. Windows are moved, resized and closed
    by the screen itself, without waiting for anyone. */
export type DisplayEvent =
  | { type: "icon-click"; id: number; button: number; ctrl?: boolean }
  /** The user closed the window; it has already gone. */
  | { type: "window-closed"; id: number }
  | { type: "window-focus"; id: number }
  /** The user wants to close a window that asks first. It is still there. */
  | { type: "window-close-request"; id: number }
  /** The menu button was pressed on the close icon of a window whose owner asked to be told. */
  | { type: "window-close-menu"; id: number }
  | { type: "box-choice"; id: number; index: number; text: string }
  /** A click on item `index` of an icons window, or (menu button only) on none: -1. */
  | { type: "item-click"; id: number; index: number; button: number; double: boolean; shift?: boolean; selection?: number[]; link?: string }
  /** In a canvas window (or, with `icon`, in the applet `id`). */
  | { type: "pointer"; id: number; phase: "down" | "up" | "move"; x: number; y: number; button: number; shift?: boolean; ctrl?: boolean; clicks?: number; icon?: boolean }
  /** An applet's size now. */
  | { type: "applet-size"; id: number; width: number; height: number }
  | { type: "applet-wheel"; id: number; x: number; y: number; notches: number }
  /** The layout the user asked for on the icon bar itself (`drop`: what was dropped on it from a viewer, the line of the first and how many); the menu button on the bar, on no icon. */
  | { type: "bar-edit"; layout: string; drop?: { at: number; count: number } }
  | { type: "bar-menu" }
  /** The theme's colours and sizes, for applets ("bar-bg" and so on: the wimp interface's create-applet lists them). */
  | { type: "theme-values"; values: [string, string][] }
  /** The time zone chosen has changed: the rule programs started from now on are to have as TZ. */
  | { type: "time-zone"; rule: string }
  /** How a window is now, for the window list (sent when any of it changes; a drag's moves at most a few times a second). */
  | { type: "window-state"; id: number; shown: boolean; workspace: number; iconised: boolean; focused: boolean; group: number; front: boolean; x: number; y: number; width: number; height: number; z: number }
  /** The workspace shown now. */
  | { type: "workspace"; current: number }
  /** The pixels asked for with `rasterise` (RGBA), or null if the picture could not be drawn. */
  | { type: "rasterised"; request: number; width: number; height: number; pixels: Uint8Array | null }
  /** Text was cut or copied on the page. */
  | { type: "clipboard"; text: string }
  | { type: "key"; id: number; key: string }
  /** Raw input in canvas `id`: every field, whatever the kind. Positions in canvas pixels; `buttons` held, bit n-1 for button n; `mods` as input-event.modifiers; `dx`/`dy` wheel notches or locked movement; `time` the page's milliseconds. */
  | { type: "input"; id: number; kind: RawInputKind; x: number; y: number; button: number; buttons: number; clicks: number; code: string; key: string; location: number; mods: number; repeat: boolean; dx: number; dy: number; time: number; text: string }
  | { type: "window-resized"; id: number; width: number; height: number }
  /** A canvas made with create-canvas-with is now with its contents here (desktop pixels), after opening or a move. */
  | { type: "window-moved"; id: number; x: number; y: number }
  /** A canvas that filled the screen (or asked to) does not: the user's doing, or it was not let (desktop 0.43.0). */
  | { type: "full-screen-ended"; id: number }
  /** What is seen of a canvas's work area now starts at (x, y) (desktop 0.25.0). */
  | { type: "window-scrolled"; id: number; x: number; y: number }
  /** OK in a save box, with what its name field held. */
  | { type: "save-typed"; id: number; name: string }
  /** A key the desktop keeps for everyone ("shutdown"). */
  | { type: "hotkey"; name: string }
  /** What is under the pointer now, in words (only while help is being watched). */
  | { type: "help"; text: string }
  /** A control of a form now has this value. */
  | { type: "form-changed"; id: number; name: string; value: string }
  | { type: "form-button"; id: number; name: string }
  /** In a form's edit mode: controls selected (`why` 0), moved or resized (1), or all as shown (2), each [name, x, y, width, height]. */
  | { type: "controls-edited"; id: number; why: number; controls: [string, number, number, number, number][]; text?: string }
  /** The options the screen kept from earlier sessions, sent once at the start. */
  | { type: "options"; values: [string, string][] }
  /** The user clicked while the busy dots showed: every start awaited is over. */
  | { type: "starting-over" }
  /** The page's window switcher wants to name these windows' tasks: the Wimp answers with "window-tasks". */
  | { type: "window-tasks"; ids: number[] }
  /** A new version of OSSys is ready, taken at the next start (the read-only option "system.update"). */
  | { type: "update-ready" }
  /** What the page found out when the Wimp asked (an unstored "option" command): "system.graphics", or "system.update" after a check. */
  | { type: "system"; name: string; value: string }
  /** What the user chose on their computer for `owner` (a host-choose): the /host paths. */
  | { type: "host-chosen"; owner: number; paths: string[] }
  | { type: "menu-choice"; index: number; text?: string; keep?: boolean }
  /** The icon of a save box in a menu was dropped on window `id` (on its item `over`, or -1): `name` is what the field held. */
  | { type: "menu-drop"; index: number; id: number; over: number; name: string; icon?: boolean }
  /** An item (with this `data`, dragged from window `from`) was dropped on window `id`, on item `index` or none (-1); or, with `icon`, on the icon-bar icon `id`. */
  | { type: "item-drop"; id: number; index: number; data: string; from: number; shift?: boolean; x?: number; y?: number; icon?: boolean }
  /** A save box's icon (window `from`, holding this name) was dropped on another program's window, or (`icon`) its icon-bar icon. */
  | { type: "save-drop"; id: number; icon: boolean; name: string; from: number; x?: number; y?: number }
  /** The user edited a text window: all of its text now. */
  | { type: "text-changed"; id: number; text: string }
  /** The selection (or caret) in a text window moved. */
  | { type: "text-selection"; id: number; start: number; end: number }
  | { type: "terminal-input"; id: number; bytes: Uint8Array }
  /** In a document window: a link was followed (`url` made whole); it was scrolled to `y`; text was found or not. */
  | { type: "document-link"; id: number; url: string; shift?: boolean }
  | { type: "document-scroll"; id: number; y: number }
  | { type: "document-found"; request: number; found: boolean }
  /** What became of a framed site: shown, or refused. `certain` is false for a guess from timing. */
  | { type: "frame-state"; id: number; state: "loaded" | "refused"; certain: boolean }
  /** What is selected in a terminal or document window now ("" for nothing). */
  | { type: "terminal-selection"; id: number; text: string }
  | { type: "terminal-size"; id: number; rows: number; cols: number };

/** What raw input reports (DisplayEvent "input"). focus-in becomes the Wimp's window-focus. */
export type RawInputKind = "key-down" | "key-up" | "text" | "pointer-down" | "pointer-up" | "pointer-move" | "wheel" | "enter" | "leave" | "focus-in" | "focus-out" | "pointer-lock" | "grab-ended";

/** The screen as the host (the page) provides it. Only the Wimp module uses this. */
export interface DisplayPort {
  send(command: DisplayCommand): void;
  /** Set by the Wimp module to hear what the user did. */
  onEvent: ((event: DisplayEvent) => void) | null;
  /** The options the screen kept from earlier sessions, known before any module starts. */
  options?: [string, string][];
  /** The time zone programs are to have, as the page worked it out: a POSIX TZ rule ("GMT0BST,M3.5.0/1,M10.5.0"). */
  tz?: string;
  /** Modules that want to hear of a stored option changing (the Wimp calls them after it has kept the new value). */
  optionListeners?: Set<(name: string, value: string) => void>;
  /** Done when the page has shown its first screen after boot (the desktop, painted). Absent where no page will ever say so (Node). */
  shown?: Promise<void>;
}

/** A WebSocket as the Net module uses one: the browser's, Node's, or a test's stand-in. */
export interface WebSocketLike {
  binaryType: string;
  /** 0 connecting, 1 open, 2 closing, 3 closed. */
  readonly readyState: number;
  /** The subprotocol the server chose, and its extensions, once open (where the WebSocket says: the browser's does). */
  readonly protocol?: string;
  readonly extensions?: string;
  /** Bytes given to send and not yet sent (where the WebSocket says: the browser's does). */
  readonly bufferedAmount?: number;
  /** Bytes, as a binary message, or a string, as a text message (programs' WebSockets). */
  send(data: Uint8Array<ArrayBuffer> | string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string; wasClean?: boolean }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** What the browser gives networking: WebSockets and fetch. Only the Net module uses this. */
export interface NetPort {
  /** A WebSocket: to the relay, or a program's own, offering `protocols`. */
  webSocket(url: string, protocols?: string[]): WebSocketLike;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** The page is served over https, so plain-http fetches would be blocked as mixed content. */
  secure?: boolean;
}

/**
 * What the page gives the Audio module: the browser's audio, with samples passing through
 * rings in shared memory. The module makes each stream's ring, tells
 * the page half to play it, and sets the ring's flags directly; what goes by message is only
 * the starting, stopping and beeping, never the samples.
 */
export interface AudioPort {
  /** Shared words the page half keeps up to date (the AUDIO_STATUS layout in @ossys/abi): read at once, with no call. */
  readonly status: Int32Array;
  /** A stream begins: play this ring (made with SampleRing.create) as stream `id`. */
  open(id: number, ring: SharedArrayBuffer): void;
  /** The stream is over (its ring's CLOSED flag is set already). */
  close(id: number): void;
  /** A beep. The page half does it whatever the module is doing, and drops it while the browser's audio is suspended. */
  tone(frequencyHz: number, durationMs: number, volume: number): void;
  /** The master gain, 0 to 1 (volume, or 0 when muted). */
  master(gain: number): void;
}

/** Host facilities that kernel-isolated modules may use directly. */
export interface HostServices {
  console: ConsolePort;
  /** Absent where there is no screen for a desktop. */
  display?: DisplayPort;
  /** Absent where there is no way out to the network. */
  net?: NetPort;
  /** Absent where there is no way to make sound. */
  audio?: AudioPort;
  /** How many processors the browser says it has (navigator.hardwareConcurrency), if it says. */
  cpus?: number;
  /** The buffer shared between processes, which the host also puts in every process's start message. */
  shared?: SharedArrayBuffer;
}

export interface ModuleContext {
  /** Looks up an imported interface. Only interfaces named in the manifest's imports succeed. */
  lookup<K extends keyof InterfaceMap>(name: K): Promise<InterfaceMap[K]>;
  /** The module's client, for anything `lookup` does not cover. */
  client: Client;
  /**
   * Lookup grants: lets processes running `program` (a path; a directory
   * covers what is in it) look up the privileged interface `iface` (a module's grantOnly
   * export). False if either is not a whole path or an interface name. Who may grant what is
   * the policy of the module that calls this. (The kernel always provides it and `grants`.)
   */
  grant?(program: string, iface: string): boolean;
  /** The grants made so far, as [program, interface] pairs. */
  grants?(): [string, string][];
  /** Takes a grant away (handles already looked up are kept). False if there was no such grant. */
  ungrant?(program: string, iface: string): boolean;
  /** The pipe behind a named pipe, for FileSwitch. (The kernel always provides it.) */
  fifo?(stat: FsStat, closed: () => void): Fifo;
  host: HostServices;
  /** Logs a line: into the kernel's ring (dmesg) and to the host. `level` is syslog's (6, info, if not given). */
  log(message: string, level?: number): void;
  /** For a module whose manifest says `checkpoint`. */
  checkpoint?: CheckpointHooks;
}

/** What `init` returns. */
export interface ModuleInstance {
  /** One implementation per interface in the manifest's exports. */
  exports?: { [K in keyof ImplMap]?: ImplMap[K] };
  /** Called by RMKill before the module's handles are revoked. */
  final?(): MaybePromise<void>;
  /** Runs one of the manifest's commands. `tail` is the rest of the command line; `confined`, the personality a confined caller is held to. */
  command?(name: string, tail: string, out: CommandOutput, confined?: string): MaybePromise<number>;
  /** Named amounts of memory the module holds, for the task list. */
  areas?(): MaybePromise<{ name: string; bytes: number }[]>;
  /** Receives a subscribed event. Return true to claim it and stop it going further. */
  event?(topic: string, payload: Uint8Array): MaybePromise<boolean | void>;
  /** Its part of a suspended session's snapshot, if it holds anything for processes: asked for only then. */
  checkpoint?(): MaybePromise<CheckpointPart>;
}

/** The default export of a JS module. */
export interface ModuleDefinition {
  manifest: ModuleManifest;
  init(ctx: ModuleContext, args: string): MaybePromise<ModuleInstance>;
}

/** What the kernel hands a new process worker (posted once, at start). */
export interface ProcessInit {
  pid: number;
  /** The parent's pid, or 0 if a module started it. */
  ppid: number;
  /** The call buffer shared with the kernel. */
  sab: SharedArrayBuffer;
  module: WebAssembly.Module;
  personality: Personality;
  args: string[];
  env: [string, string][];
  /** Handle numbers of stdin, stdout and stderr in the new process's table. */
  stdio: number[];
  preopens: { name: string; handle: number }[];
  /** After exec: what the previous program's personality asked to be passed on. */
  state?: Uint8Array;
  /** After fork: the parent's memory and the rest of what the child resumes from. */
  fork?: ForkImage;
  /** When the system started, in milliseconds, as `performance.timeOrigin + performance.now()` read then. */
  boot: number;
  /** Processor time the process has already used, in microseconds: not 0 after an exec. */
  cpu: number;
  /**
   * A program with threads: it imports its memory, shared, of this
   * size and maximum in 64 KiB pages (its custom section "ossys.memory"). The first worker makes it.
   */
  memory?: { initial: number; maximum: number };
  /**
   * A thread of a process, not its first: its id, the call buffer of the process's first thread
   * (whose header holds the process's pending signals and memory size), and what the worker that
   * created it handed over (the memory, and where to begin), untouched by the kernel.
   */
  thread?: { tid: number; process: SharedArrayBuffer; image: unknown };
  /** Its personality is turned off: the worker writes this to standard error and the process ends, 126. */
  refused?: string;
  /** Some program held the grant to attach as a tracer when this one started (a fork's child: its parent): its worker loads ptrace's part, and only such a process can be attached to. */
  attach?: boolean;
}

/** A forking process's state, sent by its worker to the kernel and on to the child's worker. */
export interface ForkImage {
  memory: ArrayBuffer;
  /** Exported mutable globals (the stack pointer), by name. */
  globals: Record<string, number>;
  /** Where the unwound call stack was saved in memory. */
  asyncify: number;
  /** The personality's own state: open files, current directory and so on. */
  state: unknown;
  /** The image of a freeze, not of a fork: the fork call that follows waits for `CheckpointHooks.release`. */
  freeze?: true;
  /** Not an image: why the personality did not take a freeze where the process was; no fork call follows. */
  refused?: string;
}

export type Personality = "wasi" | "posix" | "node";

/**
 * What the kernel keeps of a process, as plain data: what a freeze takes out and a thaw puts back.
 * `hash` is its program's (SHA-256, hex); `pending` the signals waiting for it; `cpu` its processor time in microseconds.
 */
export interface ProcessState {
  pid: number; ppid: number; pgid: number; sid: number; name: string; detached: boolean;
  args: string[]; env: [string, string][]; stdio: number[]; preopens: { name: string; handle: number }[]; hash: string;
  caught: number; ignored: number; blocked: number; caughtHigh: number; ignoredHigh: number; blockedHigh: number; noChildWait: boolean;
  pending: number; origins: [number, { pid: number; value: number; queued: boolean }][]; queue: { signal: number; pid: number; value: number; queued: boolean }[];
  stopped: boolean; stopSignal: number; stopReported: boolean; continuedUnreported: boolean;
  started: number; cpu: number; childUser: number; childSystem: number;
  /** The program the kernel found it running, for grants (Principal.program, ADR 0115): absent if none was. */
  program?: string;
}

/** A process brought to rest by `CheckpointHooks.freeze`: its state, its image, and each of its handles lent to the module that asked. */
export interface FrozenProcess {
  state: ProcessState;
  image: ForkImage;
  /** `n`: the number in the process's table; `handle`: the same object's number in the asking module's (one per object). */
  handles: { n: number; handle: number; type: string; owner: string; service: boolean; rep: object }[];
  /** Its program's bytes, where it was read from a filing system that can be written (kernel 0.7.3). */
  program?: Uint8Array;
  /** A process with threads (kernel 0.7.6): the other threads' images, each taken at its own wait; `image` holds the shared memory, copied once all were at rest. */
  threads?: ForkImage[];
}

/** A process to make again: `program` is its program's bytes (refused unless they have the hash it had; `carried`: they came with the snapshot, and are kept for the next); `handles` pairs a number in its table with one in the asking module's. */
export interface ThawProcess {
  state: ProcessState; image: ForkImage; program: Uint8Array; handles: [n: number, handle: number][]; carried?: boolean;
  /** Its other threads' ids (kernel 0.7.6): its personality starts them again, and they are given these, in this order. */
  tids?: number[];
}

/**
 * A module's own part of a snapshot: what it holds for the processes `pids`, and putting that back (for
 * the processes `pids` thawed). A module whose objects processes hold (the Wimp's windows) also describes
 * one (undefined: it cannot be put back) and makes it again from that, before the processes are thawed.
 */
export interface CheckpointPart {
  save(pids: ReadonlySet<number>): MaybePromise<unknown>;
  restore(data: unknown, hooks: CheckpointHooks, pids: ReadonlySet<number>): MaybePromise<void>;
  describe?(rep: object): unknown;
  remake?(data: unknown): MaybePromise<object>;
  /** Told of all its objects in a snapshot before a thaw makes any, whichever trees it thaws: their numbers kept free for a later thaw of the others (kernel 0.7.7). */
  reserve?(data: unknown[]): void;
  /** Why an object of its that a process holds could not be put back, "" if it could: `describe`'s answer without its effects, for a suspend's form before anything is frozen (kernel 0.7.6). */
  keeps?(rep: object): string;
}

/**
 * The kernel's hooks for suspended sessions, given only to a module whose manifest says `checkpoint`
 * and that runs in the kernel's worker: what must reach inside the process and handle tables. The rest (walking the
 * session, the snapshot and its format, the order of a freeze and a thaw) is that module's.
 */
export interface CheckpointHooks {
  /**
   * Brings a process to rest: its waiting calls are interrupted, and at its next system call its personality unwinds
   * it and hands over its image, then waits for `release`. Fails (with the reason) if that does not happen within `ms`.
   */
  freeze(pid: number, ms: number): Promise<Result<FrozenProcess, string>>;
  /** Why a process could not be frozen, as `freeze` would say before it tries; "" if it could be (kernel 0.7.3). */
  freezable(pid: number): string;
  /** A frozen process carries on (`carryOn`), or is ended. */
  release(pid: number, carryOn: boolean): void;
  /** Makes a frozen process again under its own pid and starts it from its image. */
  thaw(p: ThawProcess): Promise<Result<void, string>>;
  /** Milliseconds since the system started, as the monotonic clocks read; `rebase` sets it forward (never back). */
  uptime(): number;
  rebase(ms: number): void;
  /** How a process (one a module started) ends. */
  ended(pid: number): Promise<KernelExitStatus>;
  /** A loaded module's part, by title (its instance's `checkpoint`); null if it has none. */
  part(title: string): Promise<CheckpointPart | null>;
  /** An object of the module `title` made again (`CheckpointPart.remake`), as one of its type: a handle on it in the asking module's table (kernel 0.7.4). */
  adopt(rep: object, type: string, title: string): number;
  /** What a process holds, each object lent to the asking module as `freeze` lends it, without freezing anything (kernel 0.7.6): for a suspend's form. */
  holds(pid: number): FrozenProcess["handles"];
}

/** What the kernel needs from wherever it is running (a worker in the browser, Node in tests). */
export interface KernelHost extends HostServices {
  /** Starts the worker for a new process. `onCrash` reports a worker that died by itself. */
  startProcess(init: ProcessInit, onCrash: (message: string) => void): { terminate(): void };
  // A host must also pass a worker's { type: "fork-image", image } message to Kernel.forkImage(pid, image),
  // and a { type: "thread", image } message to Kernel.threadImage(pid, image).
  /**
   * Starts the worker of a module that has one of its own: it finds the module's
   * code by `start.name` and runs it with `serveModule`. `onCrash` reports a worker that died by
   * itself (an error nobody caught included); `onLog` is given what the module logs (its `ctx.log`), for the
   * kernel's ring. Absent where there are no workers to be had.
   */
  startModule?(start: ModuleStart, onCrash: (message: string) => void, onLog?: (message: string) => void): { terminate(): void };
  /** Finds a module's code by name, for RMLoad. Null if there is no such module. */
  loadModule(name: string): Promise<ModuleDefinition | null>;
  log(message: string): void;
  /**
   * Compiles a program whose bytes the kernel has read and hashed (`hash`: their SHA-256, in hex), as WebAssembly.compile
   * would, so that a host may hand the engine the same bytes in a form whose compiled code it keeps across visits. Must
   * give a module of exactly these bytes, else reject (the kernel then compiles them itself). Absent: WebAssembly.compile.
   */
  compile?(image: Uint8Array, hash: string): Promise<WebAssembly.Module>;
}
