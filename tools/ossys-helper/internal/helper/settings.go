package helper

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// settings are what is kept, in one file only the user can read. No token is among them, only each one's hash; nor
// anything of where the user went.
type settings struct {
	Version int                `json:"version"`
	Jobs    map[string]jobKept `json:"jobs"`
	Sites   []site             `json:"sites"`
}

type jobKept struct {
	On    bool            `json:"on"`
	Ticks map[string]bool `json:"ticks"`
	Only  bool            `json:"only,omitempty"` // a Lister's: nothing but what is on its list
	List  []string        `json:"list,omitempty"`
	Sizes map[string]int  `json:"sizes,omitempty"` // a Sizer's, by name: those the user chose
}

// site is a site in one browser that the user said yes to.
type site struct {
	ID      string   `json:"id"`
	Origin  string   `json:"origin"`
	Browser string   `json:"browser"`
	Hash    string   `json:"hash"` // SHA-256 of its token, base64
	Jobs    []string `json:"jobs"` // what it may use: those it was given a yes for, and no other
	Added   int64    `json:"added"`
}

func (s *settings) job(name string) jobKept {
	k := s.Jobs[name]
	if k.Ticks == nil {
		k.Ticks = map[string]bool{}
	}
	return k
}

func (s *settings) site(id string) *site {
	for i := range s.Sites {
		if s.Sites[i].ID == id {
			return &s.Sites[i]
		}
	}
	return nil
}

func (s *site) may(job string) bool {
	for _, j := range s.Jobs {
		if j == job {
			return true
		}
	}
	return false
}

// TokenHash is what is kept of a token. (A token is 256 random bits, so a plain hash cannot be guessed back.)
func TokenHash(token string) string {
	h := sha256.Sum256([]byte(token))
	return base64.StdEncoding.EncodeToString(h[:])
}

const settingsVersion = 1

func (a *App) load() error {
	a.kept = settings{Version: settingsVersion, Jobs: map[string]jobKept{}}
	folder, err := a.system.Folder()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return err
	}
	a.keepAt = filepath.Join(folder, "settings.json")
	text, err := os.ReadFile(a.keepAt)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var k settings
	if json.Unmarshal(text, &k) != nil || k.Version != settingsVersion {
		// (Nothing of it is guessed at: no site is paired and no job on, and the file is put aside, not written over.)
		a.keepFail = "The settings could not be read, so nothing is paired and every job is off. The old file is beside the new one, as settings-unread.json."
		return os.Rename(a.keepAt, filepath.Join(folder, "settings-unread.json"))
	}
	if k.Jobs == nil {
		k.Jobs = map[string]jobKept{}
	}
	a.kept = k
	return nil
}

// keep writes the settings, whole or not at all. Called with the lock.
func (a *App) keep() error {
	text, err := json.MarshalIndent(a.kept, "", "  ")
	if err == nil {
		var f *os.File
		if f, err = os.CreateTemp(filepath.Dir(a.keepAt), "settings-*.new"); err == nil { // (made readable by the user alone)
			_, err = f.Write(text)
			err = errors.Join(err, f.Sync(), f.Close())
			if err == nil {
				err = os.Rename(f.Name(), a.keepAt)
			}
			if err != nil {
				os.Remove(f.Name())
			}
		}
	}
	a.keepFail = ""
	if err != nil {
		a.keepFail = "The settings could not be kept: " + err.Error()
	}
	return err
}
