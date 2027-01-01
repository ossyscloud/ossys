# What's new in OSSys

OSSys is an operating system that runs in a web browser: a desktop in the style of RISC OS, with POSIX programs, bash and the GNU tools, Python and many applications underneath.

The newest release comes first, and within each release its later updates (1.3.5, 1.3.4 and so on) come before the release itself (1.3.0). A "compatibility layer" below means the part of OSSys that lets programs made for another system (Linux on x86-64 PCs, or RISC OS) run unchanged.

## Unreleased

Not yet released. This section is not shown on the public page.

- OSSys Helper, an app for Windows 11: OSSys's programs reach the internet from your own computer, with nothing else to install and no token to copy. Pair it in Configure ▸ Network. The app's window opens by saying what to do first. It can be told to allow only the addresses on a list of yours. It is new and has had little use.
- Language models on your own graphics card, by OSSys Helper: from a small one for a 4 GB card to gpt-oss 120B, for Angus and `ask`, with nothing you write leaving your computer. Turn on Models in the app, then choose it in Configure ▸ Angus. While a model works, the app shows how busy the processor and an NVIDIA card are.
- CPU, the graph on the icon bar, is now called Usage. With OSSys Helper it shows your whole computer: the processor, an NVIDIA graphics card and the memory, drawn over each other in colours you choose. Pair it in Configure ▸ Usage.
- Models inside OSSys read a text about three to four times as fast on AMD graphics cards, and two and a half times or more on NVIDIA ones. `ask --compare` measures several ways of reading on yours, as a table to copy.
- Models inside OSSys write faster on every graphics card. `ask --times` shows where the time goes, as a table to copy.
- On trial: a larger model inside OSSys, Qwen3.5 9B, for a graphics card with 8 GB of memory of its own. `ask -m qwen3.5-9b --get` tries whether it fits, then offers to download it (5.7 GB).
- Programs read large files about one and a half times as fast, so large models load sooner.
- A folder's window can change to each folder's own size as you go from one to another in it: "Resize the window to each directory's own size", in Configure's Filer section.
- Profiles: a phone, a tablet and a computer can each have a look of their own (theme, zoom, icon bar, pinboard, windows, sound) over the same home folder. Make and choose them in Configure's Profiles section, or change between them on the OSSys icon's menu. A browser new to your home folder asks which to use, a phone is offered one of its own once, and a profile may have its own start-up file; files, accounts and every other setting stay the same in all (see "Profiles" in Apps ▸ Docs).
- Tablets: windows stay on the screen when they open and when you turn it, and the one you are typing in makes way for the keyboard. A finger scrolls a folder's window.
- Phones: a flick in WebDog and other drawn windows goes on after your finger lifts, and a web page scrolls without being tapped first. The keys `|`, `/` and `-` are on narrow phones too, at a press of the last key of the row. Direct touch is remembered for each application.
- Phones: WebDog and other drawn windows have the whole width of the screen, without a second scroll bar that had nothing to scroll.
- Phones and tablets: typing with the on-screen keyboard works in WebDog, X programs and games, with Esc, Tab, Ctrl and the arrows in a row above it. A button in the title bar shows and hides the keyboard; in WebDog a tap brings it too. Accented letters do not reach WebDog or X programs yet.
- A setting for large title bars, menus, tabs and scroll bars, in Configure's Look and feel. A tablet has them unless you turn it off, and a laptop with a touch screen can turn it on.
- The Ask bar: press Ctrl-Shift-Space anywhere and type. It opens applications and files, changes settings and does sums at once, with no model needed; a question goes on to Angus. Choose another key, or none, in Configure ▸ Windows.
- Ask Angus about this, in the menus of Edit, folder windows, the Terminal and the windows programs print in, once a model is chosen. The Ask bar shows what would be sent, and nothing goes until you press Return. A program's save icon can be dragged onto Angus too.
- Show Angus a window that has no text of its own, such as a web page in WebDog, a drawing or a game: point at it, and OSSys shows you the picture before it is sent. It needs an online model that takes pictures.
- Use Angus's answers: save one, or a block of code in it, by dragging an icon; put new words back into Edit where the old ones were, with one Undo to take them out; and press the files, folders and applications it names to open them.
- With two of the models inside OSSys (Granite 4.1 3B and Qwen3.5 4B), Angus can now look in folders, read files and open things when you ask, and nothing leaves your computer. They can do nothing else to your files; to have them only talk, untick it in Configure ▸ Angus.
- Several changes Angus wants to make to files or settings come as one question, each shown whole, and you can take any out before Yes.
- The Delete key deletes what is selected in a Filer window, after asking.
- Submenus open on the right of their menu wherever there is room. They opened on the left anywhere in the right-hand part of the screen.
- On a small screen, typing in a window wider than the screen no longer pushes the whole desktop sideways.
- Angus reads PDFs, Word, Excel, PowerPoint and OpenDocument files, and pictures. A picture is made smaller, without the place or camera kept in it, and OSSys shows you exactly what will be sent before you say yes. Pictures need an online model that takes them (see "Showing it a file" in Apps ▸ Docs ▸ Angus).
- If Angus speaks of a file but read, made or changed none for that answer, OSSys says so above it: models sometimes say that they saved a file when they did not. Asked for a program or a text, it is told to save it as a file and open that, not an empty Edit.
- Angus can export a whole conversation as a Markdown file, and shows below the answer that it is working, at what and for how long.
- Angus shows how long the conversation is, in tokens, and how many the model can hold.
- Ask again with another model: below Angus's answer are the other models that could answer the same question. Only ones of the same company, or on your own computer as the first was, so your words go nowhere new.
- A model for programming: choose one in Configure ▸ Angus, and Angus asks it when your question is about code, and says so.
- Think first: with Qwen4 in OSSys Helper, tick it in Angus's window for harder questions. The answer is better and comes later. Questions about programming are thought about first without the tick.
- Angus in the Terminal: type `angus` to talk, or `angus "question"` for one answer (see "In the Terminal" in Apps ▸ Docs ▸ Angus).
- A session you suspend comes back whole in another browser even if you opened a Terminal the moment its icon appeared.
- Programs with threads take less of the processor while their threads wait, and a waiting thread is no longer woken by mistake.
- In programs with threads, real-time signals and the signals of timers arrive at once; some came late.
- WebDog: links within a page go to their place, and Back and Forward go through them, without loading the page again.
- WebDog: links that a page's own buttons follow for you work; a page opens a window by itself only just after you press something in it. Pages' timers run in the right order and wait no longer than they ask.
- WebDog answers sooner on pages with much script: the address bar, presses and scrolling get a turn between a page's own pieces of work, and pages with large style sheets are laid out faster. On YouTube's own pages the link to the lighter page comes as soon as the player does.
- Video in web pages plays more smoothly in WebDog, and takes much less of the processor, most of all on a dense screen: the browser shows it itself. If a video looks wrong, untick "Let the browser show web pages' video itself" in Configure ▸ System, under Video, and start WebDog again.
- WebDog tells a page when its window changes size, so what a page sizes by script, such as YouTube's video, follows the window.
- WebDog: half-clear bars no longer grow darker as a page is redrawn.
- WebDog: pages with an empty style element no longer lose the scripts after it.
- Fortran programs whose loops are marked with OpenMP or OpenACC can run those loops on the graphics card in Chrome and Edge: build them with `flang -foffload=webgpu`. It is for learning and trying things out, and simple loops are slower that way (see "Fortran loops on the graphics card" in Apps ▸ Docs).
- MPI programs in C, C++ and Fortran can be built and run in a Terminal, over several of your processor's cores: `mpicc`, `mpicxx`, `mpifort` and `mpiexec -n 4` (see "MPI" in Apps ▸ Docs).
- Several WireGuard tunnels: keep one for the office and one for home, each with its own name, and choose which is in use in Configure ▸ Network or with `tunnel use`. One is on at a time, and nothing slips outside as you go from one to another (see "A WireGuard tunnel" in Apps ▸ Docs).
- npm asks before a package runs commands as it is installed. It shows the packages and the very commands, and remembers your answer; a no installs them without running anything (see Apps ▸ Docs ▸ Node.js programs).
- If you confine MS-DOS or BBC Micro programs, they now reach only their own folders and what you open with them, not the rest of your home folder. Keep each DOS game in a folder of its own.
- WebDog keeps up better on pages that change all the time, such as YouTube's lists and news sites: a change works out again only the styles it can touch. Amazon's front page and BBC News no longer close it.
- Video on YouTube's full page plays much more smoothly in WebDog on a display that Windows or macOS scales up, as most laptops' are.
- WebDog uses far less of the processor on pages with SVG pictures in them, as most sites with icons have: YouTube's full page, for one.
- LibreOffice: Export Directly as PDF works. A sheet protected in Excel can be unprotected with its password.
- LibreOffice no longer offers passwords and signatures it cannot make. A `.docx` or `.xlsx` file saved with a password lost what was in it, a PDF exported with one could not be opened, and Digital Signatures ended the program.
- Angus tests the programs it writes: it asks to build and run one, shows you what happened, and if it failed offers to correct it and try again. Choose Don't ask in Configure ▸ Angus and it does this by itself. Your files and the network are out of the program's reach.
- OSSys's questions for Angus have Yes and No at the top, and a change to a file no longer makes you scroll to its end first. Don't ask, for making and changing files, now covers programs and scripts too.
- OSSys Helper: each model is marked suitable or unsuitable for your computer, and you choose how long a conversation it can hold.

## 1.6 (30 to 31 December 2026)

### 1.6.1 (31 December 2026)

- What GIMP, PDF and NeoMutt keep in temporary files (pictures, documents being printed, mail) is out of reach of confined programs. If NeoMutt starts a confined Linux editor or viewer for you, put `set tmp_dir=/tmp` in `~/.neomuttrc`.
- A link that a confined program makes no longer leads your other programs to write where that program could not, such as `~/.bashrc` at your next `git commit`. They are told "Permission denied" (see "Confining other systems' programs" in Apps ▸ Docs).
- A confined program can no longer leave packages or settings at the top of your home folder or `/tmp` for Node and npm to find from all your projects. Projects it can write are still its to change: "Confining other systems' programs" in Apps ▸ Docs says what that means before you run one.
- A confined Linux program can no longer read, draw on, move or close your other programs' windows, or change the settings X programs start with. Copying, pasting and dragging between programs work as before; tools such as xdotool act on their own windows only.
- OSSys's own Node, started by a confined program, can start other programs, as `npm install` does. It failed before.
- Git also asks before `git rebase --continue` runs commands from a paused rebase's list. Those you give with `git rebase -x` run without a question.
- In the PDF viewer, drag over text to highlight it and type a comment, double-click to add a note, click a note to read or change it, and drag a note to move it. Undo and Redo, five colours, and Save keeps it all in the PDF.
- The PDF viewer asks for the password when a PDF needs one, and asks before a save that would make a signature invalid.
- A plain program started with `2>&1` keeps both its streams when it closes one of them.
- Two computers with the same home folder no longer undo each other's settings: each saves only what was changed on it.
- Pins on the pinboard are no longer lost when your home folder is connected late. A pin whose file cannot be reached is kept, and shown again when it can.
- In a browser new to your home folder, your pins and a theme or icon set of your own appear as soon as the folder is connected, and what you pinned there before is added to them.
- A folder's window opens at the size you last gave it. The sizes are remembered in this browser.
- What you have confined or turned off in Configure's Personalities stays so when a browser new to your home folder is connected to it.
- A settings file that is damaged is left as it is, and you are told, where before it was written over.
- No more red frame and "OSSys asks" round OSSys's own windows that have a field for a password or key.
- Configure's System window is narrower, like the others.
- Configure ▸ Angus on a Windows computer says how to have the browser use a faster graphics card, if there is one.
- WebDog: pressing a video on YouTube, in search results or beside another video, opens it. YouTube still refuses some, music above all, where it does not allow them to be played outside its own site. Presses on other sites that lay something see-through over their links work too.
- WebDog: video takes less of the processor where the graphics card decodes it, and high-definition clips have their right colours.
- WebDog no longer ends without warning on some pages that change while they load, among them articles on Wikipedia.
- WebDog: a tick box's label can be pressed where it is part of a line of text, and links in a line change as you point at them.
- A YouTube video opens in WebDog's lighter page, the player alone, which is much quicker than YouTube's whole page. A link under the video opens the whole page, with its description and comments.
- Angus asks less. In Configure ▸ Angus ▸ What it may do, each kind of action is now Don't ask, Ask once or Ask every time. With Ask once, your yes counts until Angus quits, for what the question says: a folder and those in it, one website, one application. Angus's window lists what you agreed to, and you can take it back. What you had unticked stays Don't ask; what was ticked is now as shipped.
- OSSys's questions about Angus always have the buttons No and Yes.
- Angus's field to write in is at the bottom of its window, as wide as the window, and holds several lines (Shift and Return begin a new one).
- Closing Angus's window no longer stops what it is doing: its icon shows how far it is, and Stop is in the icon's menu.
- A suspended session comes back whole even if some of its programs were started before your home folder was connected. If a program still cannot carry on, or a file cannot be put back, you are told, and the suspended session is kept.
- Five more models for `ask` and Angus to use inside OSSys: Qwen3.5 2B and 4B, MiniCPM5 2B, Gemma 4 E2B and Ministral 3 3B. Choose one in Configure's Angus, which says who made each, what it takes and what it is good for. The one you have unless you choose is as before.
- Before a model is downloaded, OSSys says so if this browser will not give it the memory.
- The test of the graphics card compares more of a model's words before the card is trusted with it.
- Models inside OSSys write faster on the graphics card in Chrome and Edge. `ask --times` shows where the time goes, as a table to copy.
- Both Granite models run wholly on the graphics card, and write faster by it. `ask -m granite-4.1-3b` asks a model by name, whichever is chosen in Configure.

### 1.6.0 (30 December 2026)

- Configure's windows are no wider than they need to be: long explanations wrap, Network's among them.
- Git asks before it runs commands that a repository itself names, in its hooks or its settings, and asks again only if they change. `git ossys-trust` shows them (see "Git" in Apps ▸ Docs).
- Files with holes (parts never written, which take no room) keep them when copied, archived with `tar -S` or kept in a suspended session, and `fallocate` can free a part of a file in /tmp or a memory folder.
- Node's own test runner: `node --test`, and `node:test` in programs.
- More npm packages run in Node, the coding agent Pi among them (see "Node.js programs" in Apps ▸ Docs).
- PIA, an application for Private Internet Access's VPN (Apps ▸ Internet): sign in, choose a region, connect. It is OSSys's own, not made or endorsed by Private Internet Access, and needs the network relay.
- PIA can take connections in: tick it, and the one port PIA forwards reaches a program of yours that listens on it. Off unless you tick it.
- Freeciv, a turn-based game of building an empire, against computer players or other people (Apps ▸ Games). Join Game reaches a server elsewhere, through the network relay; `freeciv-host` in the Terminal runs a game that others can join, with a password.
- `ask`, in the Terminal: puts a question, or a text to summarise or rewrite, to a small language model that runs entirely on your computer. The first time, it offers to download the model (1 GB); after that it works offline.
- Programs can compute on the graphics card, where the browser has WebGPU and you tick Let programs use the graphics card for computing in Configure ▸ System (off unless you do). `ask` then uses the card for the texts it should finish sooner.
- The model inside OSSys is timed on your computer at the first question, and Angus uses the processor or the graphics card, whichever is better here, on mains or on battery. Configure ▸ Angus says which and why, and lets you choose.
- Angus, an assistant to talk with (Apps ▸ Utilities). It is off until you choose the model that answers in Configure ▸ Angus: OpenAI, Anthropic or OpenRouter with a key of your own, a server of yours, or the small model that runs inside OSSys and sends nothing anywhere. It reads a file only if you show it one or say yes, and with an online model or your own server it can, when you ask, look at the list of your windows, arrange them, and open applications and documents. For anything that could do harm, OSSys asks you first, in a box of its own that no program can cover; you choose in Configure what is asked about. Each thing it does is said in the window, with exactly what was sent. It can also write and change text files in your home folder, and a few settings: you are shown every line that goes and comes before you say yes, and Put back undoes it for 30 days. It can run a command, shown to you first: it sees one folder that you agree to, and no network. 
- Angus shows its plan for a request that takes several steps, ticks off what was done, and tells you by a notice when it needs an answer or has finished.
- Angus can put two to four windows side by side.
- Show Angus a window: press Show a window, point at it, and Angus is given its text once you have seen it and said yes.
- Angus can read a web page. OSSys asks each time and shows the whole address; no cookies of yours are sent. It needs the network relay.
- A choice of two models inside OSSys, for Angus and `ask`: the small one, and one twice the size that is better at sums and reasoning and about half as fast (Configure ▸ Angus).
- A program can use more than 2 GB of memory. Before, it failed once it passed that.
- The record of what Angus did is kept where no program can change it. You can read it and clear it in Angus and in Configure.
- Open Annihilation, an engine for Total Annihilation, with your own game data (Apps ▸ Games).
- Geany, Mousepad, AbiWord, Gnumeric, Claws Mail, LibreOffice, GIMP and Inkscape open and save files with OSSys's own file chooser, their own choices (an encoding, a file format) on it. Where a program's dialog has more than it can show, More options... brings that dialog up.
- An application that a resumed session starts again (GIMP, LibreOffice and Inkscape are) gets the settings it starts with. GIMP lost its icons.
- Games and other programs that go full screen fill the whole screen, and come back to their window as it was. Hold Esc for a second to leave, whatever the program does, or press the mark in the top left corner, which says whose window it is.
- The file chooser can save: a name, a new directory, a question before a file is replaced.
- The file chooser shows a small preview of the picture selected.
- Threaded programs get large blocks of memory faster in Chrome, Edge and other browsers built on Chromium.
- A program whose parent has ended is told so (`getppid` says 1), and can ask for a signal when it happens.
- Text copied outside OSSys can be pasted, with the keys that paste, in every program that draws its own window: WebDog's address bar, the GTK applications, xterm.
- In Firefox on Linux, a middle click in a program's window no longer pastes the text selected elsewhere into another window.
- First support for phones: windows fill the screen one at a time, a finger scrolls the Terminal, and a row of keys gives it and Edit Esc, Tab, Ctrl and arrows. Title bars and menus are larger wherever the main pointer is a finger. Hold for the menu, in every window; hold, then drag to move files or select text; a drag scrolls WebDog too. OSSys can go on the home screen, can keep your session as you leave it (Configure ▸ Checkpointing), and says so at the next start if the phone ended it. See "OSSys on a phone" in Apps ▸ Docs.
- A browser closed at the very end of a checkpoint no longer spoils the session kept in Dropbox or other cloud storage.
- An urgent notification stays until you click it.
- Programs you confine in Configure ▸ System are held more tightly. They no longer change any name in /home that begins with a dot, or an application's `!Boot`; take the keyboard from your shell in a Terminal; reach other programs' UDP on this machine; or read the system's log. As before, nothing is confined unless you tick it.
- Confined programs no longer reach OSSys's own working files, which have left /tmp, or npm's cache.
- Confined Linux programs have a home of their own, /home/linux/home, for their settings. What apt installed runs at the prompt by name, confined. Settings they made in /home before are not moved: copy what you want to keep.
- A help page says what confining a program does, and what it does not: it can still read and change your files in /home, and use the network.
- Videos in WebDog no longer stay blank where the network relay allows few connections.
- WebDog shows a page while it is still loading, in place of a white window.
- WebDog finds the pages you have visited again as you type in the address bar, by their address or title. They are kept in your home directory, for 90 days at most; the menu button in the address bar clears them or stops them being kept.
- WebDog keeps its cookies from one run to the next, which it never did before, so sites know you again; "Clear cookies..." in the address bar's menu deletes them all, and signs you out.
- YouTube's own pages work in WebDog, signed out: the home page, searching, channels, and a video's page with its description, comments and the list of others, with YouTube's embedded player in it. The page with the player alone is still there (`video_player_page` in WebDog's choices opens videos in it).
- `debug` and `lldb` debug programs with threads: all of them stop together, and you can look at each. `debug`, `lldb` (`attach -p`) and `trace` can attach to a running program, with threads or without, and one started with `OSSYS_DEBUGGABLE=1` can then have breakpoints. `trace` shows every thread's calls.
- A confined program started with `2>&1` no longer loses the output of commands it runs with `2>&1` themselves.

## 1.5 (28 to 29 December 2026)

### 1.5.2 (29 December 2026)

- LLDB, a full debugger for C and C++ programs built inside OSSys. It and `debug` now stop where a program crashes.
- Icons for GIMP and Archives.
- GIMP opens and exports WebP pictures.
- Player and WebDog have the browser OSSys runs in decode video, where it can: skipping about in a film is quicker. To have OSSys's own decoder always, untick Decode video with the browser's decoder in Configure ▸ System.
- A video in WebDog whose sound stops before its pictures plays to its end, and the page is told that it ended.
- The BBC Micro is now for the members of the group `bbc`, as MS-DOS programs are for `dos`. Your ROMs and saved states stay where they are. A BBC Micro left running in a session suspended before this version does not come back: start it again.
- `*ungrant` at the Supervisor's prompt takes away what `*grant` gave.
- Find offers to search the mounted folders it passed over, and adds what it finds there to the list.
- Git's side-by-side view keeps old and new at the same width, each scrolling by itself, and shades the part of a line that changed.
- `rm -r`, `find`, `du` and `grep -r` no longer stop with "Operation not permitted" in directories more than a few levels deep.
- In Firefox, a program that starts too many threads is told so, where before nothing more could be started in OSSys until some had ended.

### 1.5.1 (29 December 2026)

- A theme such as Frost is no longer refused at the start ("it hides a box window's mark") when suspended sessions are waiting to be resumed.

### 1.5.0 (28 December 2026)

- Starting OSSys after an update no longer fails now and then in Chrome, Edge and other browsers made from Chromium ("the kernel did not answer within 10s"), nor waits five seconds. The first start on the new version takes about a second longer than others.
- The volume control and the other icon bar applets appear sooner after the desktop, most of all the first time OSSys is opened in Firefox (about a second sooner there).
- ScummVM copes with damaged MP3 files: its MP3 decoder checks the lengths a file claims before it reads.
- Video can be decoded by the browser OSSys runs in, for Player and WebDog together: tick Decode video with the browser's decoder in Configure ▸ System. It is experimental and off unless you turn it on. Player then has the browser show the pictures itself.
- Playing a video for long no longer fills the computer's memory and ends the page in Chrome, Edge and other browsers made from Chromium; nor does a large game or other program that draws with OpenGL ES (a fault since 1.4.0).
- Player's picture follows its window when the window is resized, and no longer stops now and then while the sound goes on.
- `video-bench` in the Terminal plays a clip with OSSys's own video decoder and with the browser's, and prints what each cost on your computer.
- A BBC Micro costs the computer about a quarter of the work it did: the 6502 code it runs most is translated as it runs (Configure ▸ BBC Micro can turn that off), and the picture is drawn in runs.
- Doom's window can be made any size: the picture is scaled by the desktop, and the game uses less of the processor.
- A directory viewer opens tall enough to show everything in it, where the screen has room: Apps needs no scrolling.
- A debugger for C programs: `debug`. In the Terminal, `debug ./prog` stops a program built with `-g` at a line or a function, steps by lines, and shows the call stack and variables. The help page "debug: stepping through a C program" says how.
- LLDB can step through a program by way of `debugserver`: `next` over a call stops at the line after it, where it could skip lines or run to the end.
- `debug` names the right file and line in programs built by `clang -g` in OSSys, where it could name one of the C library's.
- `debug` and `debugserver` say so when a program was built in a way that gives them no lines to stop at, and which option to build it with.
- `trace -p` and `debugserver --attach` attach to a program that is already running. No program may do this until you allow it: type `*grant /bin/trace ossys:kernel/attach` at the Supervisor's prompt, then start the program to be examined (one started before the grant cannot be attached to), and start the tracer by its whole path (`/bin/trace -p 12`). Even then it cannot attach to a system service, to a program that has been given a privilege of its own, to a program of a compatibility layer, or to one that has said it must not be examined (`prctl(PR_SET_DUMPABLE, 0)`). An attached program shows its system calls, signals and memory; breakpoints still need the program to be started by the debugger.
- MS-DOS programs that compute run about three times as fast where they are given all the processor (`cycles = max` in their `dosbox.conf`). The parts of a program that run often are now translated to WebAssembly instead of being interpreted. A program that goes wrong this way can have `core = normal` in its `dosbox.conf`.
- An MS-DOS window keeps its size when the program changes screen mode, and animation costs less. The DOS picture is handed to the desktop at its own size and scaled there, in the shape the monitor would give it; before, each frame was stretched to the window by the emulator, which took a third of its time when the whole screen changed.
- GIMP, for editing pictures, where the optional graphics component is built. It is in Apps ▸ Graphics; its own pictures (.xcf) open in it, and other pictures' menus in the Filer have Open with GIMP. Its scripts (Script-Fu and Python) are not there, and a tablet's pressure does not reach it.
- MS-DOS programs run at full speed with cycles = max. Set to `max` in a `dosbox.conf`, the speed fell in a browser to almost nothing; it now settles at what the computer can give. A DOS prompt left alone takes half the processor time it did, or less.
- Inkscape, for vector drawings (SVG), where the optional graphics component is built. It is in Apps ▸ Graphics, and a drawing's menu in the Filer has Open with Inkscape. Its extensions (which are Python programs) are not there, and a tablet's pressure does not reach it.
- `trace` shows a program's system calls, and with `-f` those of the programs it starts; programs can trace their children with ptrace.
- Notebook: cells are edited where they are on the page. Edit makes the cell itself the place to type; Shift-Return runs it and moves on, Ctrl-Return runs it, Escape leaves it. The separate editor window is gone.
- Notebook: formulas are shown as pictures. LaTeX between dollar signs in a text cell, and a value that is mathematics (SymPy's), is drawn as a formula; what cannot be drawn (a matrix) is shown as written.
- Notebook and `ipython`: Tab completes more. Completion now reads the code as well as asking Python, so it knows a function's parameters and what a call returns. The first completion takes a second or two.
- NumPy's linear algebra is several times faster in the built-in Python: a product of two 500 by 500 matrices takes a fifth of the time, solving equations a third, and `svd` and `eigh` half. NumPy now uses the same library as SciPy (OpenBLAS) for large matrices, loaded the first time a program needs it; `import numpy` and drawing a figure take no longer.
- A first matplotlib figure in a new home appears sooner (the list of fonts comes with the system instead of being made then).
- Notebooks: open and run Jupyter notebooks (.ipynb) with the built-in Python. A new application, Notebook, in Apps ▸ Programming: cells run with IPython, tables and figures appear under them, and what is saved opens in Jupyter elsewhere. Opening a notebook runs nothing; running a cell runs its Python as you, as in the Terminal. `ipython` is in the Terminal too.
- WebDog plays video that pages stream in pieces (Media Source Extensions). Many sites do not give a video as one file: the page fetches it a few seconds at a time and hands the pieces to the player, which is what this adds. YouTube's own page may still not allow it, as it refuses browsers it does not recognise.
- ScummVM, for adventure games you own: add a game from your own files. It is in Apps ▸ Games where the games component is installed, with every engine of ScummVM's that can be built here (over a hundred, for many hundreds of games) and with MP3 and FLAC sound for games compressed with ScummVM's tools; no game comes with it.
- When a video is too heavy to decode in time, WebDog keeps it in step with its sound by skipping pictures.
- Git shows changes side by side, and settles conflicts by choosing sides. A diff can be shown in two columns, old beside new, with the changed part of a line marked; a file in conflict opens with ours beside theirs, and you choose ours, theirs or both for each conflict.
- PDF: highlight text and add notes, saved into the PDF itself. Drag across text with Shift held to select it, then choose Highlight on the menu (or press Ctrl-H); Add note on the menu puts a note where you opened it. Save (Ctrl-S) writes them into the file as standard PDF annotations, which other PDF readers show. They carry no name and no date.
- A clipboard history applet. On the icon bar under Modern and Frost (add it under Classic in Configure's Icon bar section), it lists the last 20 texts you copied; choosing one makes it the clipboard again, and it has Clear history and Pause. The list is kept in memory only, never in your storage or the browser, and is gone when you log out.
- Your settings are read from your storage every time it connects. Now and then, on a fast computer, the desktop looked for `/home/!Boot` a moment before your Dropbox (or other storage) had become `/home`: your `!Boot` and `!Run` were then not run, your stored settings were not read, and this browser's settings could be saved over them.
- With a WireGuard tunnel on, programs' web requests go through it too. Requests that programs make through OSSys (npm, Mail, apt, Python's `ossys.net`) to the tunnel's addresses were refused before; a small service now makes them through the tunnel, so with `AllowedIPs = 0.0.0.0/0` they work. Such a request no longer passes through your browser: it reaches any server, sends none of the browser's headers, and checks certificates against OSSys's own list.
- LibreOffice's Draw and Math as the applications Diagrams and Formula, where the optional office component is installed. Drawings (`.odg`, and Visio's, CorelDRAW's and Publisher's files) and formulas (`.odf`, `.mml`) open in them with a double-click.
- WebDog plays video and audio in pages.
- WebDog plays YouTube videos: a video's address opens a page of WebDog's own holding YouTube's embedded player. YouTube asks every page that frames its player which site it is, and is told the site this OSSys is served from; "The page itself" on that page opens YouTube's own.
- WebDog: YouTube's own pages show their contents (their player does not play yet).
- WebDog: sliders and bars that pages draw can be clicked and dragged (YouTube's progress bar among them); Home and End reach the page; YouTube's Shorts, live and nocookie addresses open the player page.
- ctypes in the built-in Python: C libraries called from Python, and Python functions called back from C.
- pandas 3.1 in the built-in Python, beside NumPy and matplotlib.
- SciPy 1.18, scikit-learn 1.10 and SymPy 1.14 in the built-in Python: linear algebra, optimization, integration, statistics, sparse matrices, machine learning and symbolic mathematics, with nothing to download first. They are fetched only when a program imports them.
- Find: search files by name and by contents. A new application in Apps ▸ Utilities, and Find on a directory viewer's menu opens it on that directory. Where your files are kept outside the browser (Dropbox, a host folder and the like), a search of contents says how much it would read and asks first.
- WebDog: subgrid layout, `::part()` styling, and script animations that build on one another.
- A BBC Micro, with your own ROMs (`!BBCMicro`): a start, as far as BASIC's prompt.
- Presentations (.pptx, .ppt, .odp) open from the Filer, as PDF, by LibreOffice.
- `soffice` converts documents in a Terminal.
- MS-DOS programs run in a window of their own, for members of the group `dos`.
- MS-DOS on the desktop: the `!DOS` application and a DOS menu (Ctrl with the menu button) with Send keys. A DOS window has F12, Ctrl-F2 and the desktop's other keys while it has the keyboard, all but the window switcher's.
- MS-DOS: disc images and DOSBox configurations open with their drives, Open with DOS in the Filer, and drop a disc image or folder on a DOS window to use it there. A game in a read-only place keeps its saves in `~/DOS/Saves`.
- Sound from SDL programs and MS-DOS follows what happens on the screen more closely: the sound device holds about 20 ms of it, where it held 150 ms. MS-DOS programs play General MIDI music through FluidSynth.
- Node programs end when their children are unref'ed.
- esbuild-wasm and Vite 7 work in Node, with npm overrides; `tsx` runs TypeScript.
- Node programs can serve HTTPS and HTTP/2 to programs in OSSys.
- A help page for Node.
- A WireGuard tunnel's endpoint may be an IPv6 address.
- BBC Micro: disc images (`.ssd`, `.dsd`) open from the Filer and boot; what a program saves is written back.
- Programs can list network interfaces; timers that run a function in a thread work, and so do message-queue notifications.
- `npm help-search` finds npm's help pages.
- Node programs resume TLS sessions.
- The BBC Micro has sound, a menu (Break, Pause, discs, speed, screenshots, save states) and its own section in Configure; a disc dropped on a running machine goes in its drive.
- Git ignores commands set in a repository's included config files, and a repository can no longer point its work tree outside its folder.
- A personality's programs (Linux, RISC OS, MS-DOS, the BBC Micro) reach what your other programs do. Configure ▸ System can confine a personality's programs to its own files, your home and the folders you open with it or drop on it.
- Every window shows whose it is. The system's own requests for passwords and keys are marked in red, and no program can imitate that mark.
- Sessions suspended by OSSys 1.3 resume with their programs started again.
- WebDog seeks long videos at once, and plays AV1.
- WebDog: videos wait for a click before playing with sound (a choice: `autoplay`).
- Chat, a client for Mattermost: channels, direct messages and threads, live. It signs in with a personal access token or a password and code, and keeps neither once it quits.
- Windows 3.1 from your own disc image (!Win31), with a pointer that moves freely in and out of its window if you allow its driver.
- A DOS folder's own dosbox.conf now wins over OSSys's settings.
- WebDog's video controls show how much has loaded.
- In full screen in Chrome, Ctrl-T opens a new tab in the window in front and Ctrl-Tab moves between tabs. Alt-T opens a new tab in the Filer too.
- Window shadows can be turned on or off in Look and feel.
- A file chooser for programs: the system's own window, which names the program that asks. A program you have confined is lent the file you choose for it.
- Edit's icon menu has Open..., and the BBC Micro's Insert... picks a disc image in the chooser.
- LibreOffice's Writer, Calc and Impress open in windows on the desktop as Write, Sheets and Slides, where the optional office component is installed. Documents, spreadsheets and presentations open in them with a double-click, and a presentation's menu has View as PDF.
- A file's menu can offer more ways to open it (`filer openwith`).
- Linux programs use shared memory at about the speed of their own.
- Linux X programs draw through shared memory (MIT-SHM).
- Ctrl-Z stops Linux programs and the programs they start.
- `strace` and `gdb` for Linux programs: `strace` shows a program's system calls, and its children's with `-f`; `gdb` runs a program with breakpoints, steps, its variables and registers. Both work on a program they start themselves, and `gdb` on one without threads.

## 1.4 (25 to 26 December 2026)

### 1.4.1 (26 December 2026)

- `mv` no longer replaces files or folders it should keep: moving into an existing empty folder, `mv -n`, `mv -b` and `mv -i` now work as on Linux.
- A WireGuard tunnel that cannot be read at start keeps the network shut, and says so, rather than letting traffic go outside it.
- Importing a tunnel notes when names would be looked up outside it.
- Git says when it trusts a new SSH host key, with its fingerprint.
- Linux X programs share the desktop's clipboard.
- X programs' windows close at once.

### 1.4.0 (25 December 2026)

#### Desktop

- A Welcome window at the first start (Welcome... on the OSSys menu brings it back).
- Notifications, with the recent ones listed from the OSSys menu and a `notify-send` command for scripts.
- What's new... on the OSSys menu.
- A Source code page: every program OSSys is built from, with its licence.
- Recovery copies of unsaved documents in Edit and AbiWord.
- Submenus are easier to reach with the pointer.
- A new document opens in the Edit already running.
- Applications in sight in the Filer start sooner the first time.

#### Storage

- Your home folder in an S3-compatible bucket (Backblaze B2, Cloudflare R2, Amazon S3 and others).
- Changes a storage provider cannot take for now are kept in the browser and sent later, with Sync now and Discard waiting changes in Configure. On by default for S3 buckets, optional for Dropbox, Google Drive and OneDrive.
- Log out makes the browser forget your storage (its connection, the offline copy of your files, changes not yet sent and kept downloads), and asks first. The same happens when a different account signs in.

#### Applications and tools

- nano, Perl, jq, bc (with dc), tmux and GNU Screen.
- NumPy and matplotlib in the standard `python`.
- Faster starts for large programs (Geany, Mousepad, WebDog, Python, Configure, Edit).
- WebDog: much faster layout of large pages, and many gaps in layout, styles and scripts filled.
- Games: Quake II (Yamagi Quake II) and Vanilla Conquer, each with your own game data.
- SDL games can be scaled to fit their window.
- Node: HTTP/2, `cluster`, drawing in desktop windows, `npm help`, `npm audit`, and working commands in `node_modules/.bin` on cloud storage.
- A Node package can no longer change the Node runtime that later programs load.
- A WireGuard VPN for programs, IPv4 and IPv6, set up in Configure's Network section or with the `tunnel` command. What the browser itself fetches does not go through it.
- Help pages for the WireGuard tunnel and each kind of storage, in the Docs folder of Apps.

#### Linux programs

- Ready-to-use tools without `apt`: `man`, `htop`, gcc and the libraries X programs need.
- `cc` and `c++` in OSSys itself (clang).
- Linux programs can run OSSys's own commands.
- Linux and RISC OS programs are kept further apart from the rest of the system: they see only their own processes and terminals, cannot change the files in your home folder that other programs run when they start, and cannot watch or control other X programs' windows. They can still read and write the rest of your home folder.
- X programs start in about a tenth of a second instead of a second.
- Shared memory between Linux programs.
- apt runs confined and checks Debian's signed index.

#### RISC OS programs

- Much faster: ARM code is translated as it runs, 32-bit and 26-bit.
- Printing.
- Pointer shapes, the desktop font, and text files sent to a running StrongED or Zap.
- Zap and !MemNow run.

#### Suspended sessions

- Everything a suspended session keeps is now encrypted.
- Geany, Mousepad, AbiWord, Gnumeric, Claws Mail and HexChat come back exactly as they were.
- More is kept: `/run`, timers, message queues, semaphores, and libraries loaded while running.
- Smaller checkpoints: only what has changed is written.
- Sessions suspended by an earlier release come back with their files, windows and layout.
- Suspending without a key keeps the session's windows and programs.
- Suspend lists the programs that cannot be frozen and lets you cancel, try again or go on.
- Fixes to windows, pointers and X programs after a resume.

#### Under the bonnet

- More of what Linux programs expect: `/var`, `/run`, time zones by name, event, timer and signal descriptors, message queues and semaphores.
- UDP to the machine's own address, and packet mode on pseudo-terminals.
- The browser's cache of the system no longer grows with every release.
- OpenGL programs in Chromium no longer leak memory.
- A program's rights go by the program file actually running, not by the name it gives itself.
- A notification whenever the WireGuard tunnel's configuration is set or cleared.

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
