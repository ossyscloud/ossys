// Package system is what the app needs of the operating system, and all that is particular to one: where the settings
// go, starting when the user signs in to the computer, and the window and icon (Windows) or the terminal (Linux, for now).
package system

import (
	"os"
	"path/filepath"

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

var _ helper.System = (*System)(nil)
