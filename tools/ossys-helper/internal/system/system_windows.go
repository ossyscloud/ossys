package system

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"ossys-helper/internal/helper"
)

// System on Windows: an icon by the clock with a menu, and a window drawn by WebView2, which is part of Windows 11. All of
// it lives on one thread, the one Run is called on; other parts of the app post it messages. Nothing here has a view of
// what is shown: that is helper.Page, and what it says goes to helper.App.Do.
type System struct {
	folder string
	app    *helper.App
	base   atomic.Uintptr // the unseen window the icon and the messages belong to
	window uintptr        // the one the user sees, once it has been opened
	view   *edge.Chromium
	making bool
	secret string
	joined uint32 // the message Explorer sends when it has started again, and forgotten the icon
	mutex  windows.Handle
}

const (
	baseClass, viewClass = "OSSysHelperBase", "OSSysHelperWindow"

	msgIcon  = 0x8000 + 1 // WM_APP on: the icon was clicked
	msgOpen  = 0x8000 + 2 // the user opened the app
	msgAsked = 0x8000 + 3 // a site asks

	itemOpen, itemPause, itemQuit = 1, 2, 3
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	registerClass    = user32.NewProc("RegisterClassExW")
	createWindow     = user32.NewProc("CreateWindowExW")
	defWindowProc    = user32.NewProc("DefWindowProcW")
	findWindow       = user32.NewProc("FindWindowW")
	postMessage      = user32.NewProc("PostMessageW")
	getMessage       = user32.NewProc("GetMessageW")
	translateMessage = user32.NewProc("TranslateMessage")
	dispatchMessage  = user32.NewProc("DispatchMessageW")
	postQuit         = user32.NewProc("PostQuitMessage")
	registerMessage  = user32.NewProc("RegisterWindowMessageW")
	showWindow       = user32.NewProc("ShowWindow")
	setForeground    = user32.NewProc("SetForegroundWindow")
	allowForeground  = user32.NewProc("AllowSetForegroundWindow")
	setWindowPos     = user32.NewProc("SetWindowPos")
	flashWindow      = user32.NewProc("FlashWindowEx")
	isVisible        = user32.NewProc("IsWindowVisible")
	createIcon       = user32.NewProc("CreateIcon")
	createMenu       = user32.NewProc("CreatePopupMenu")
	appendMenu       = user32.NewProc("AppendMenuW")
	trackMenu        = user32.NewProc("TrackPopupMenu")
	destroyMenu      = user32.NewProc("DestroyMenu")
	getCursor        = user32.NewProc("GetCursorPos")
	loadCursor       = user32.NewProc("LoadCursorW")
	dpiForSystem     = user32.NewProc("GetDpiForSystem")
	setDPIAwareness  = user32.NewProc("SetProcessDpiAwarenessContext")
	notifyIcon       = shell32.NewProc("Shell_NotifyIconW")
	getModule        = kernel32.NewProc("GetModuleHandleW")
)

type classEx struct {
	size, style                        uint32
	proc                               uintptr
	classExtra, windowExtra            int32
	instance, icon, cursor, background uintptr
	menuName, className                *uint16
	smallIcon                          uintptr
}

type point struct{ x, y int32 }

type message struct {
	window  uintptr
	message uint32
	w, l    uintptr
	time    uint32
	at      point
	private uint32
}

// NOTIFYICONDATAW, whole.
type iconData struct {
	size             uint32
	window           uintptr
	id, flags        uint32
	callback         uint32
	icon             uintptr
	tip              [128]uint16
	state, stateMask uint32
	info             [256]uint16
	version          uint32
	infoTitle        [64]uint16
	infoFlags        uint32
	guid             windows.GUID
	balloonIcon      uintptr
}

type flashInfo struct {
	size           uint32
	window         uintptr
	flags          uint32
	count, timeout uint32
}

func text(s string) uintptr { return uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(s))) }

func New(folder string) *System {
	b := make([]byte, 16)
	rand.Read(b)
	return &System{folder: folder, secret: hex.EncodeToString(b)}
}

func (s *System) Folder() (string, error) { return folder(s.folder, helper.Name) }
func (s *System) Store() (string, error)  { return store(s.folder, helper.Name) }
func (s *System) Listening(int)           {}

func (s *System) Trouble(why string) {
	windows.MessageBox(0, windows.StringToUTF16Ptr(why), windows.StringToUTF16Ptr(helper.Name), windows.MB_ICONERROR|windows.MB_SETFOREGROUND)
}

// First: whether this is the only one running for this user. A second shows the first one's window, and goes.
func (s *System) First() bool {
	h, err := windows.CreateMutex(nil, false, windows.StringToUTF16Ptr(`Local\OSSysHelper`))
	if err != windows.ERROR_ALREADY_EXISTS {
		s.mutex = h // (kept as long as the app runs)
		return true
	}
	if w, _, _ := findWindow.Call(text(baseClass), 0); w != 0 {
		allowForeground.Call(^uintptr(0))
		postMessage.Call(w, msgOpen, 0, 0)
	}
	return false
}

// ---- starting when the user signs in

const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`

func command() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return `"` + exe + `" --background`
}

func (s *System) LoginStart() (bool, bool) {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE)
	if err != nil {
		return true, false
	}
	defer k.Close()
	v, _, err := k.GetStringValue(helper.Name)
	return true, err == nil && v == command()
}

func (s *System) SetLoginStart(on bool) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if on {
		return k.SetStringValue(helper.Name, command())
	}
	if err := k.DeleteValue(helper.Name); err != nil && err != registry.ErrNotExist {
		return err
	}
	return nil
}

// ---- the icon

// picture draws the icon, a ring on a rounded square: blue, or grey while paused.
func picture(paused bool) uintptr {
	const n = 32
	dots := make([]byte, n*n*4)
	mask := make([]byte, n*n/8)
	back := [3]byte{0xd0, 0x6f, 0x1f} // blue, green, red
	if paused {
		back = [3]byte{0x80, 0x80, 0x80}
	}
	for y := range n {
		for x := range n {
			dx, dy := 2*x-n+1, 2*y-n+1
			cx, cy := max(abs(dx)-21, 0), max(abs(dy)-21, 0)
			if cx*cx+cy*cy > 100 {
				mask[(y*n+x)/8] |= 0x80 >> (x % 8)
				continue
			}
			c := back
			if d := dx*dx + dy*dy; d > 120 && d < 420 {
				c = [3]byte{0xff, 0xff, 0xff}
			}
			copy(dots[(y*n+x)*4:], []byte{c[0], c[1], c[2], 0xff})
		}
	}
	h, _, _ := createIcon.Call(instance(), n, n, 1, 32, uintptr(unsafe.Pointer(&mask[0])), uintptr(unsafe.Pointer(&dots[0])))
	return h
}

func abs(n int) int { return max(n, -n) }

func instance() uintptr { h, _, _ := getModule.Call(0); return h }

var icons [2]uintptr

// icon adds (0), changes (1) or removes (2) it. `say` is a notice from it, if any.
func (s *System) icon(what uintptr, say string) {
	d := iconData{window: s.base.Load(), id: 1, flags: 1 | 2 | 4, callback: msgIcon, icon: icons[0]} // (message, icon, tip)
	d.size = uint32(unsafe.Sizeof(d))
	tip := helper.Name
	if s.app.Paused() {
		d.icon, tip = icons[1], tip+" (paused)"
	}
	copy(d.tip[:], windows.StringToUTF16(tip))
	if say != "" {
		d.flags |= 0x10
		copy(d.infoTitle[:], windows.StringToUTF16(helper.Name))
		copy(d.info[:], windows.StringToUTF16(say))
	}
	notifyIcon.Call(what, uintptr(unsafe.Pointer(&d)))
}

func (s *System) menu() {
	m, _, _ := createMenu.Call()
	defer destroyMenu.Call(m)
	checked := uintptr(0)
	if s.app.Paused() {
		checked = 8
	}
	appendMenu.Call(m, 0, itemOpen, text("Open"))
	appendMenu.Call(m, checked, itemPause, text("Pause"))
	appendMenu.Call(m, 0x800, 0, 0)
	appendMenu.Call(m, 0, itemQuit, text("Quit"))
	var at point
	getCursor.Call(uintptr(unsafe.Pointer(&at)))
	setForeground.Call(s.base.Load()) // (or the menu would stay when the user clicks elsewhere)
	chosen, _, _ := trackMenu.Call(m, 0x100|0x2, uintptr(at.x), uintptr(at.y), 0, s.base.Load(), 0)
	switch chosen {
	case itemOpen:
		s.open(true)
	case itemPause:
		s.app.Pause(!s.app.Paused())
		s.icon(1, "")
	case itemQuit:
		postQuit.Call(0)
	}
}

// ---- the window

// Asked is called from another thread.
func (s *System) Asked() { postMessage.Call(s.base.Load(), msgAsked, 0, 0) }

func (s *System) broken(err error) {
	s.icon(2, "")
	s.Trouble(fmt.Sprintf("The window of %s has failed, and the app closes. Start it again.\n\n%v", helper.Name, err))
	os.Exit(1)
}

// open shows the window, making it the first time. Without `front` it takes nothing from what the user is doing.
func (s *System) open(front bool) {
	if s.making {
		return
	}
	if s.window == 0 {
		if v, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(""); err != nil || v == "" {
			s.Trouble("The window needs Microsoft Edge WebView2, which is part of Windows 11 and was not found here. It can be had from Microsoft, as \"WebView2 Runtime\".")
			return
		}
		dpi, _, _ := dpiForSystem.Call()
		dpi = max(dpi, 96)
		w, _, err := createWindow.Call(0, text(viewClass), text(helper.Name), 0x00cf0000, 0x80000000, 0x80000000, 640*dpi/96, 680*dpi/96, 0, 0, instance(), 0)
		if w == 0 {
			s.Trouble(fmt.Sprintf("The window could not be made: %v", err))
			return
		}
		s.window, s.making = w, true
		v := edge.NewChromium()
		v.SetErrorCallback(s.broken)
		v.DataPath = filepath.Join(os.Getenv("LOCALAPPDATA"), helper.Name, "WebView2")
		v.SetGlobalPermission(edge.CoreWebView2PermissionStateDeny)
		v.MessageCallback = func(m string, _ *edge.ICoreWebView2, _ *edge.ICoreWebView2WebMessageReceivedEventArgs) {
			if said, ours := strings.CutPrefix(m, s.secret); ours {
				was := s.app.Paused()
				v.Eval("got(" + s.app.Do(said) + ")")
				if was != s.app.Paused() {
					s.icon(1, "")
				}
			}
		}
		v.Embed(w)
		if settings, err := v.GetSettings(); err == nil {
			settings.PutAreDevToolsEnabled(false)
			settings.PutAreDefaultContextMenusEnabled(false)
			settings.PutIsStatusBarEnabled(false)
			settings.PutAreBrowserAcceleratorKeysEnabled(false)
		}
		v.NavigateToString(helper.Page(s.secret))
		s.view, s.making = v, false
	}
	if front {
		showWindow.Call(s.window, 9) // SW_RESTORE
		setForeground.Call(s.window)
	} else if seen, _, _ := isVisible.Call(s.window); seen == 0 {
		showWindow.Call(s.window, 4) // SW_SHOWNOACTIVATE
	}
	s.view.Resize()
	s.view.Show()
}

func (s *System) proc(w uintptr, m uint32, wp, lp uintptr) uintptr {
	switch {
	case w == s.base.Load() && w != 0:
		switch m {
		case msgIcon:
			switch uint32(lp) {
			case 0x0202: // WM_LBUTTONUP
				s.open(true)
			case 0x0205: // WM_RBUTTONUP
				s.menu()
			}
			return 0
		case msgOpen:
			s.open(true)
			return 0
		case msgAsked:
			s.open(false)
			s.icon(1, "A site asks to use this computer. Open this app to answer.")
			if s.window != 0 {
				f := flashInfo{window: s.window, flags: 3 | 12} // (caption and taskbar, until it comes to the front)
				f.size = uint32(unsafe.Sizeof(f))
				flashWindow.Call(uintptr(unsafe.Pointer(&f)))
			}
			return 0
		case s.joined:
			s.icon(0, "")
			return 0
		}
	case w == s.window && w != 0:
		switch m {
		case 0x0010: // WM_CLOSE: the app goes on, as its icon
			showWindow.Call(w, 0)
			if s.view != nil {
				s.view.Hide()
			}
			return 0
		case 0x0005: // WM_SIZE
			if s.view != nil {
				s.view.Resize()
			}
		case 0x0003: // WM_MOVE
			if s.view != nil {
				s.view.NotifyParentWindowPositionChanged()
			}
		case 0x0007: // WM_SETFOCUS
			if s.view != nil {
				s.view.Focus()
			}
		case 0x02e0: // WM_DPICHANGED: moved to a screen of another scale
			r := (*edge.Rect)(unsafe.Add(unsafe.Pointer(nil), lp))
			setWindowPos.Call(w, 0, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), 0x14)
			return 0
		}
	}
	r, _, _ := defWindowProc.Call(w, uintptr(m), wp, lp)
	return r
}

// Run shows the icon, and the window if `show`, until the user quits.
func (s *System) Run(app *helper.App, show bool) {
	runtime.LockOSThread()
	s.app = app
	setDPIAwareness.Call(^uintptr(3)) // (per monitor, version 2: -4)
	windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED)
	icons = [2]uintptr{picture(false), picture(true)}
	arrow, _, _ := loadCursor.Call(0, 32512)
	proc := windows.NewCallback(func(w uintptr, m uint32, wp, lp uintptr) uintptr { return s.proc(w, m, wp, lp) })
	for _, name := range []string{baseClass, viewClass} {
		c := classEx{proc: proc, instance: instance(), icon: icons[0], smallIcon: icons[0], cursor: arrow, background: 6, className: windows.StringToUTF16Ptr(name)}
		c.size = uint32(unsafe.Sizeof(c))
		registerClass.Call(uintptr(unsafe.Pointer(&c)))
	}
	joined, _, _ := registerMessage.Call(text("TaskbarCreated"))
	s.joined = uint32(joined)
	base, _, err := createWindow.Call(0, text(baseClass), text(helper.Name), 0, 0, 0, 0, 0, 0, 0, instance(), 0)
	if base == 0 {
		s.Trouble(fmt.Sprintf("%s could not start: %v", helper.Name, err))
		return
	}
	s.base.Store(base)
	s.icon(0, "")
	defer s.icon(2, "")
	if show {
		postMessage.Call(base, msgOpen, 0, 0)
	}
	var m message
	for {
		if r, _, _ := getMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0); int32(r) <= 0 {
			return
		}
		translateMessage.Call(uintptr(unsafe.Pointer(&m)))
		dispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
}
