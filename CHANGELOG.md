# What's new in OSSys

OSSys is an operating system that runs in a web browser: a desktop in the style of RISC OS, with POSIX programs, bash and the GNU tools, Python and many applications underneath.

The newest release comes first, and within each release its later updates (1.3.5, 1.3.4 and so on) come before the release itself (1.3.0). A "compatibility layer" below means the part of OSSys that lets programs made for another system (Linux on x86-64 PCs, or RISC OS) run unchanged.

## Unreleased

Not yet released. This section is not shown on the public page.

### Desktop

- A Welcome window at the first start explains the mouse buttons, the icon bar, the Filer, connecting your home folder, Apps, the Terminal and Help; Welcome... on the OSSys menu brings it back.
- Notifications: programs can show a small notice in a corner of the screen, or the browser's own notification while the tab is hidden (if you allow it in Configure). Alarm uses them, failed scheduled tasks report through them, and the `notify-send` command is there for scripts.
- Every notification names the program that sent it, and the system's own are marked as such. The browser's notifications are limited to three a minute from any one program.
- Notifications... on the OSSys menu lists the session's last fifty notices.
- What's new... on the OSSys menu opens these notes in a new browser tab.
- A Source code page lists every program OSSys is built from, with its licence and where its source is, and System info links to it and to the page's notices of others' work.
- Edit keeps recovery copies of documents with unsaved changes, while your home folder is kept, and offers to recover them at its next start. Copies of untitled documents are encrypted with your account's key, so your storage never holds them as plain text; without a sign-in, untitled documents get no copy. Copies belonging to an Edit still running in another browser, or kept with a suspended session, are left alone.
- AbiWord saves a backup of each named document in your home folder every two minutes into the same recovery folder, and the Filer points you to it after a crash. Untitled documents get no backup.
- Submenus stay open while the pointer crosses other entries on its way to them.
- Opening a new document in Edit while Edit is running uses the Edit that is already open.
- Applications start sooner the first time when you have looked at their folder for a moment: OSSys fetches the applications in sight in the background (never on Data Saver, a slow or mobile connection, or offline).

### Storage

- An S3-compatible bucket (Backblaze B2, Cloudflare R2, Amazon S3 and others) can hold your home folder, set up in Configure's Storage section.
- Changes that a storage provider cannot take for now are kept in the browser and sent later, and Configure's Storage section lists them and has a Sync now button. This is on by default for S3 buckets and optional for Dropbox, Google Drive and OneDrive, where it also allows saving while offline.
- Before your home folder first moves to an S3 bucket that is new to this browser, the page asks you to confirm.
- Log out now makes the browser forget your storage: its connection, the copy of your files kept for offline use, and any changes not yet sent. It asks first, saying how many changes would be lost and offering Sync now. The same happens when a different account signs in on that browser.
- The box saying that changes are kept in this browser while the storage refuses them appears once, not again each time it tries later.
- Configure's Storage section has a Discard waiting changes button beside Sync now, which asks first and then puts your files back to what the storage holds.

### Applications and tools

- New command-line tools: nano, Perl, jq, bc (with dc), tmux and GNU Screen.
- NumPy and matplotlib are now in the standard `python`, with figures shown in desktop windows. They are fetched only when first used.
- On a first visit, programs such as Configure, Edit, Geany and WebDog open a little sooner: the files each needs to start are fetched together rather than one after another.
- In Chrome and other Chromium browsers, large programs such as Geany, WebDog and Python start sooner after the first visit: the browser keeps them compiled between visits.
- Geany and Mousepad are less than half their former size and open their windows sooner, by a quarter of a second or more on a first start.
- WebDog lays out large pages much faster, and fills many gaps in layout, styles and scripts: fixed boxes stay put while scrolling, animations are more complete, styles apply to inline SVG pictures, check boxes and radio buttons keep their state as web pages expect, and hidden frames load.
- Games: Quake II (Yamagi Quake II, with your own game data, and its music from your own tracks), and Vanilla Conquer, which runs the engines of two classic strategy games of 1995 and 1996 with your own game data.
- Games written with SDL can ask for their window to be scaled to fit.
- Node programs gain HTTP/2 (clients, and servers without TLS), `cluster` (workers sharing one port), drawing in a desktop window's pixels from `ossys/wimp`, and `inspector` (with no debugger to connect).
- `npm help` shows npm's manual pages, and `npm audit` works in the browser when the network helper (ossys-netd) is running.
- `npm install` in a home folder kept in Dropbox or a folder of your computer now makes working commands in `node_modules/.bin`.
- A package that needs a native addon built now fails its install at once, saying why, and loading a `.node` file names the file and what it is.
- A Node package can no longer reach the browser's stores for Node programs, so it cannot change the copy of the Node runtime that later programs load; that copy is also checked before each use.
- A WireGuard VPN for programs: import your server's configuration file in Configure's Network section (or with the `tunnel` command), and programs' connections, pings and name lookups for the addresses it covers, IPv4 and IPv6, go through it, by the relay. With a relay, Browse fetches pages at those addresses through it. Its key is kept encrypted in this browser and forgotten at Log out. Importing a new configuration while it is on keeps it on.
- What the browser itself fetches does not go through the VPN. What programs ask it to fetch from the addresses the tunnel covers is refused rather than sent outside it, and so is IPv6 when the tunnel covers every IPv4 address and no IPv6 one. OSSys's own requests, and sites shown in Browse's Framed and Tab views, go as without it.
- The VPN tunnel carries on by itself when the connection to the relay drops and comes back, or when the server restarts; while it cannot reach its server, programs are told at once rather than after a wait. Log out says when it will also forget the VPN's key.
- Help pages in the Docs folder of Apps explain the WireGuard tunnel and each way of keeping your files (in memory, Dropbox, Google Drive, OneDrive, an S3 bucket, a folder on your computer, a folder on an SSH server); double-click one to read it in Browse. Configure's Storage and Network sections, and its window for an S3 bucket, have Help buttons that open the right page, and `tunnel help` says where the tunnel's page is.

### Linux programs

- The Linux compatibility layer (offered to users in the `linux` group) now carries a set of ready-to-use tools without needing `apt`: `man` with manual pages, `htop`, and gcc for compiling C, as well as the libraries X programs need. Members find them by name straight away, after OSSys's own programs. OSSys also has its own `cc` and `c++` now (its compiler, clang), for make, CMake and configure scripts.
- Linux programs can run OSSys's own commands, such as `sed` or `ls`, so their scripts and makefiles work.
- Linux programs, and anything they start, run apart from the rest of the system: they see only their own processes and terminals. They can still read and write your home folder.
- X programs under Linux start in about a tenth of a second instead of a second, using a ready-made font cache.
- Linux programs can share memory with each other (shared mappings, `shm_open`, System V shared memory, process-shared locks), but never with programs outside the group they were started in.
- apt runs confined as a Linux program does, refuses an old or forged index and any path outside ~/linux, and keeps Debian's signed index (about 10 MB more in ~/linux/var/lib/apt).
- Linux and RISC OS programs can no longer change the files in your home folder that other programs run or read when they start (`!Boot`, `.bashrc`, `.profile`, your crontab, Python's and npm's own folders there, `.ssh`, `.gitconfig` and other programs' settings) or see your suspended sessions and recovery copies. They cannot send keys to, grab the keyboard or mouse from, watch the typing in, or read the contents of other X programs' windows (an X program's menus and drags still work in its own windows), and their windows are marked with their system's name.

### RISC OS programs

- The RISC OS compatibility layer (offered to users in the `riscos` group) runs programs much faster: frequently used ARM code is translated as it runs, for both 32-bit and old 26-bit programs.
- RISC OS programs can print, through the browser's print dialog.
- Pointer shapes, the desktop font, and text files sent to a running StrongED or Zap, as they are sent to Edit.
- Zap and !MemNow now run.

### Suspended sessions

- A suspended session's in-memory files, such as those in `/tmp`, are now encrypted where they are kept, as its programs already were, and never lie in `/tmp` unencrypted on the way, where Linux programs could have read or changed them.
- A suspended session also keeps `/run`, and programs' timers, event counters, message queues and semaphores, so programs that use them carry on instead of being started again.
- Checkpoints write only what has changed since the last one, so a steady checkpoint stores a small fraction of what it did before.
- What a suspended session keeps of your work (the text in its terminals, their folders, window titles and the commands that ran) is now encrypted as well.
- Geany and Mousepad come back from a suspended session exactly as they were, unsaved text and undo history included, also with a dialog open, after a file chooser has been used, or during a build in Geany.
- AbiWord, Gnumeric, Claws Mail and HexChat now come back from a suspended session exactly as they were, also with a dialog open, and their programs are half the size they were. A file held open for writing in a `/home` kept in Dropbox is saved when the session is suspended.
- A session suspended by an earlier release comes back with its files, windows and layout, its programs started afresh.
- Suspending without a key (for example, offline or without sign-in) now keeps the session's windows and programs instead of failing, and says which files could not be kept.
- Programs that load libraries while running (Quake II, for one) now carry on after a resume.
- Suspending a program with a thread asleep no longer fails from time to time.
- A program drawing to X while it was suspended (Geany during a build, for one) no longer comes back unable to go on: nothing it wrote to the X server as the session was suspended is lost.
- If some programs, or a Terminal's command, cannot be frozen at the moment you suspend, Suspend now stops and lists them all in one window, so you can cancel, try again, or suspend anyway, with each listed program first asking you to save your work (a Terminal comes back with a new shell, its screen kept).
- A program's window that had set a pointer shape of its own (a GTK program's, often) now comes back from a suspended session where it was, with its picture and the keyboard if it had it.
- Windows no longer come back from a suspended session a little larger each time, and a Terminal's first output after a resume no longer overwrites the line above its prompt.
- In an X program (a GTK application among them) a header or button the pointer has passed over no longer stays lit once the pointer has left its window.

### Under the bonnet

- The system's files now show the date the system was built, instead of 1 January 1970.
- More of what Linux programs expect: `/var`, `/run`, `/etc/localtime`, and time zones by name (`TZ=Europe/London`), following the zone chosen in Configure; event, timer and signal descriptors; message queues and semaphores between processes; resizable pipes; file change times; and very large sparse files in memory.
- Programs can send UDP to the machine's own address, without the network.
- Terminal programs can use packet mode on pseudo-terminals.
- Programs can load libraries while their other threads keep running.
- The browser's cache of the system no longer grows with every release: files no release needs any more are removed while the desktop is idle.
- OpenGL programs in Chromium no longer leak memory with each frame.
- A program can no longer gain the system's own rights, or have its notifications marked as the system's, by giving itself the name of one of the system's programs: rights go by the program file actually running.
- Each time the WireGuard tunnel's configuration is set or cleared, a notification says so and names where its traffic goes.
- Logging out, or another account signing in, now also deletes the downloads the browser kept for the account, and a browser an older release used is cleared when the first account signs in.

## 1.3 (14 to 19 December 2026)

### 1.3.5 (19 December 2026)

- Folders from Dropbox, Google Drive or OneDrive can be mounted anywhere, whichever service holds your home folder.
- A folder on an SSH server can be mounted (from the command line, or as an SSH folder in Configure ▸ Storage), and reconnects by itself after a drop, asking for the password when it must.
- Storage folders can be connected, disconnected and removed; the Filer has Mount..., Disconnect, and a folder can be added by dragging its icon.
- Large programs start faster from a cloud or computer folder.
- OneDrive's files can be read again, and its sign-in always asks which account to use.
- Ctrl-S saves in Edit, Draw, Paint, WinEd, ResEd and Mail.
- Alt-T opens a new tab in Terminal and Edit (the browser keeps Ctrl-T).
- A program's window can be scaled to fit, keeping its shape, and programs can leave out window furniture they do not need.
- A Filer window is titled by its directory's own name.
- Tasks are named after the application they run.
- Sound for Linux programs.
- Many fixes that let more Debian programs run, among them `man`, `bash` and Node.js.
- The RISC OS compatibility layer gains sockets, nested windows, task windows, three mouse buttons, an optional RISC OS desktop font and many smaller fixes.
- The sound device takes 24-bit and 32-bit samples.
- Fixes to threads waking for signals and to file writes at an offset.

### 1.3.4 (15 December 2026)

- Suspend and Resume show a progress bar naming the stage.
- More of the desktop's own programs (Clock, CPU, Volume, Tasks, Storage) carry on exactly after a resume; a shell is suspended even when some of its programs cannot be, and you are told which did not come back as they were.
- A waiting update is now taken at the next start, whatever sessions are kept.

### 1.3.3 (15 December 2026)

- Configure ▸ Checkpointing gains Default, Cancel and Set, a choice of session to resume at start, and each session's true size.
- Suspended sessions take less space (compressed), and a checkpoint that has not changed is not written again.
- The task list's buttons can take the icon bar's colour or your own, and a new window's button goes last.

### 1.3.2 (15 December 2026)

- Applications can be kept resident or not.
- The task list has its own section in Configure and a Settings entry on its menu, with options for flat buttons, grouped windows, icons only and spacing; a grouped button gives a menu of its windows.

### 1.3.1 (14 December 2026)

- A program whose threads change their signal masks together no longer locks up.
- WebDog lays out pages such as the BBC News front page as other browsers do (flex order, stretched columns, heights).

### 1.3.0 (14 December 2026)

#### New

- Linux programs: x86-64 Linux programs run through a compatibility layer (offered to users in the `linux` group), with a translator to WebAssembly of OSSys's own. A trimmed Debian system provides their libraries, and `apt` installs Debian's packages into your home folder (where the network relay is available).
- Archives as folders: double-click a zip or tar file in the Filer to open it as a folder, change it, and have it written back; Extract on its menu unpacks it.
- RISC OS programs (offered to users in the `riscos` group): RISC OS's own Paint, Draw, WinEd and Edit run on the desktop, with sound, and many more applications start.

#### Storage

- Your home folder, and mounted folders, can be kept in Google Drive or OneDrive as well as Dropbox.
- Dropbox storage is quicker: deletes take effect at once, small files are saved in batches, files are fetched ahead while a folder is read, and the saving notice shows its progress.
- Copying a file on cloud storage is done by the storage service itself where it can.
- Programs can serve a folder tree that is then mounted for others to use.
- Fixes to suspending programs with threads.

#### Desktop

- Edit opens text that is not UTF-8 (such as RISC OS's Latin-1) and saves it back unchanged, keeps line endings, and opens BBC BASIC programs as listings, coloured, saving them tokenised again.
- Sharper icons on dense screens (icons may have double-resolution versions), and a mark on folders where storage is mounted.
- A small icon size for the Filer.
- Chinese, Japanese and Korean text and colour emoji, with the fonts fetched only when needed.
- A mounted or unmounted folder shows at once in open Filer windows.
- Where the browser has no WebGL 2, graphics fall back to software, and a program that needs OpenGL says why.

#### Applications

- X2Go sessions fill their window.
- WebDog gains canvas, web workers, container queries, MutationObserver and ResizeObserver, web fonts loaded later, better flex and grid layout, and many other fixes.

## 1.2 (10 to 12 December 2026)


The first releases built from OSSys's public source repositories: the base under the BSD licence, with the parts under other licences (the GNU tools, WebDog, the GTK applications, the games and others) each in a repository of its own.

### 1.2.7 (12 December 2026)

- The PDF viewer has a scroll bar.
- An X2Go session follows its window's size against a real X2Go server too.

### 1.2.6 (11 December 2026)

- Checkpoints while you work: every 1, 2, 5 or 10 minutes, set in Configure ▸ Checkpointing, made only if you have done something.
- Optionally ask before leaving the page: the reload and Back keys bring up a box offering Suspend... or Leave.
- The icon bar can take any colour, be partly see-through, and have its icons packed as tightly as you like.
- Filer items line up in neat columns, and smaller icons sit closer together.

### 1.2.5 (11 December 2026)

- Picture thumbnails in the Filer at their own size (set in Configure), including for large pictures, made in the background.
- A Large icon size for the Filer.

### 1.2.4 (11 December 2026)

- Images, a new picture viewer: PNG, JPEG, animated GIF, WebP, TIFF and more.
- The PDF viewer fits its page to the window and has Zoom.
- Mail can sign in to read mail only, or mail without the calendar, for organisations that allow no more.
- An X2Go session follows its window's size.
- Very large program windows (up to 8192 pixels a side) can be shown.

### 1.2.1 (10 December 2026)

- Sharp on high-density screens: drawings, applets, matplotlib figures, X programs, X2Go, WebDog and the media player.
- The busy indicator shows while a program is fetched for its first run.

### 1.2.0 (10 December 2026)

#### Desktop

- Suspend... on the OSSys menu keeps your session under a name, to be resumed at a later start, wherever your home folder is connected. Programs carry on exactly where they were where they can; sessions can be renamed in Configure.
- Frost, a new optional theme with rounded corners and frosted-glass menus and icon bar.
- A resumed Terminal window keeps its text's colours and styles.

#### Applications

- X2Go lists a server's sessions to resume, suspend or end, and shows the session in a window.
- Widelands is smaller and handles errors properly.
- A `lua` command.
- RISC OS programs (an optional compatibility layer): RISC OS programs and desktop applications such as Paint run in OSSys windows, and can pass files to one another.

#### Under the bonnet

- Programs can talk to each other over TCP within OSSys (never reached from outside the browser).
- Python supports IPv6.
- Compatibility layers can be added as separate parts, and the programs they run are confined to what each allows.
- ELinks now uses GnuTLS for secure sites.

## 1.0 (7 December 2026)


The first release. OSSys 1.0 is:

### 1.0.1 (7 December 2026)

- Restart on the OSSys menu asks first.
- Log out on the OSSys menu when OSSys is used with sign-in.

### 1.0.0 (7 December 2026)

#### Desktop

- A RISC OS-style desktop, in Classic and Modern styles, with themes and icon sets: icon bar, menus on the second mouse button, window switcher, workspaces, a task list, and applets for the clock, processor load (by task) and volume.
- The Filer for files and applications: copy and paste, drag and drop, thumbnails, files dragged in from and out to your computer, and printing through the browser.
- Configure for every setting, and a Help application.
- A sign-in screen, and your home folder kept in Dropbox or a folder on your own computer, so your files and settings follow you.
- Works offline once loaded, and updates itself when nothing is running.

#### Applications

- Edit, Paint, Draw, Alarm, Chars, SciCalc, Scribble, Mail with Calendar (Microsoft accounts), Browse, Git, X2Go, a Terminal, WinEd and ResEd for window design, and games (Patience, Puzzle, Scrapyard, Mechanism).
- WebDog, a web browser based on NetSurf, with JavaScript, and the text browsers ELinks and Lynx.
- From other projects: Geany, Mousepad, AbiWord, Gnumeric, Claws Mail, HexChat, a media player (mpv), a PDF viewer (MuPDF), gnuplot, Graphviz, calc, and the games OpenTTD, LinCity-NG, Widelands, Doom (with Freedoom) and XPlanet.

#### Programs and languages

- bash with the GNU tools, OpenSSH, cron and scheduled tasks, NeoMutt, and many more command-line programs.
- Python as the built-in language, with threads, virtual environments, and scientific Python (NumPy, matplotlib) in a separate interpreter.
- Node.js programs and npm, in a sandbox of their own; QuickJS for small scripts.
- C and C++ programs compiled for OSSys; clang, make, Ninja and CMake can also run inside it when the compilers are built in.
- X programs, OpenGL ES, SDL and sound.

#### Under the bonnet

- Networking through a relay: programs reach the internet, including WebSockets, through a small helper on your computer or one provided with the sign-in.
- One browser tab runs OSSys at a time; another tab can take over.

