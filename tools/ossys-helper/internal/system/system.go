// Package system is what the app needs of the operating system, and all that is particular to one: where the settings
// go, starting when the user signs in to the computer, and the window and icon (Windows) or the terminal (Linux, for now).
package system

import (
	"os"
	"path/filepath"
	"runtime"

	"ossys-helper/internal/helper"
)

// folder is the user's own folder for settings: %APPDATA% on Windows, $XDG_CONFIG_HOME or ~/.config on Linux.
func folder(given, name string) (string, error) {
	if given != "" {
		return given, nil
	}
	base, err := os.UserConfigDir()
	return filepath.Join(base, name), err
}

// store is the user's own folder for large things: %LOCALAPPDATA% on Windows (%APPDATA% may be copied from computer to computer), $XDG_DATA_HOME or
// ~/.local/share on Linux.
func store(given, name string) (string, error) {
	if given != "" {
		return filepath.Join(given, "models"), nil
	}
	if runtime.GOOS == "windows" {
		base, err := os.UserCacheDir()
		return filepath.Join(base, name, "Models"), err
	}
	if base := os.Getenv("XDG_DATA_HOME"); filepath.IsAbs(base) {
		return filepath.Join(base, name), nil
	}
	home, err := os.UserHomeDir()
	return filepath.Join(home, ".local", "share", name), err
}

var _ helper.System = (*System)(nil)
