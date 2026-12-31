package models

import (
	"archive/tar"
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Unpacking Ollama's package into a new folder. Its hash has been checked, so it is what its makers published; it is still
// let make nothing but plain files and folders below that folder, and no more bytes than are known to be in it.

const filesMost = 2000

var errPackage = errors.New("the package holds something it should not, so it was not unpacked")

type unpacker struct {
	root    *os.Root
	left    int64
	files   int
	stopped func() bool
	came    func(int64)
	done    int64
}

func unpack(from, folder string, most int64, stopped func() bool, came func(int64)) error {
	if err := os.Mkdir(folder, 0o700); err != nil {
		return err
	}
	root, err := os.OpenRoot(folder)
	if err != nil {
		return err
	}
	defer root.Close()
	u := &unpacker{root: root, left: most, stopped: stopped, came: came}
	if strings.HasSuffix(from, ".zip") {
		return u.zip(from)
	}
	f, err := os.Open(from)
	if err != nil {
		return err
	}
	defer f.Close()
	r, end, err := unzstd(f)
	if err != nil {
		return err
	}
	defer end()
	return u.tar(tar.NewReader(r))
}

// name gives a path of the package's as one below the folder, or refuses it.
func (u *unpacker) name(n string) (string, error) {
	n = strings.TrimSuffix(n, "/")
	// (A backslash or a colon is a separator, a drive or a second stream of a file on Windows.)
	if n == "" || path.Clean(n) != n || strings.ContainsAny(n, "\\:\x00") || !filepath.IsLocal(filepath.FromSlash(n)) {
		return "", errPackage
	}
	if u.files++; u.files > filesMost {
		return "", errPackage
	}
	return filepath.FromSlash(n), nil
}

func (u *unpacker) file(name string, r io.Reader, run bool) error {
	if err := u.root.MkdirAll(filepath.Dir(name), 0o700); err != nil {
		return err
	}
	mode := fs.FileMode(0o600)
	if run {
		mode = 0o700
	}
	f, err := u.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer f.Close()
	buf := make([]byte, 1<<20)
	for {
		if u.stopped() {
			return errStopped
		}
		n, err := r.Read(buf)
		if u.left -= int64(n); u.left < 0 {
			return errPackage
		}
		if _, err := f.Write(buf[:n]); err != nil {
			return err
		}
		u.done += int64(n)
		u.came(u.done)
		if err == io.EOF {
			return f.Close()
		}
		if err != nil {
			return err
		}
	}
}

func (u *unpacker) zip(from string) error {
	z, err := zip.OpenReader(from)
	if err != nil {
		return err
	}
	defer z.Close()
	for _, e := range z.File {
		name, err := u.name(e.Name)
		if err != nil {
			return err
		}
		switch mode := e.Mode(); {
		case mode.IsDir():
			err = u.root.MkdirAll(name, 0o700)
		case mode.IsRegular():
			var r io.ReadCloser
			if r, err = e.Open(); err == nil {
				err = errors.Join(u.file(name, r, true), r.Close())
			}
		default:
			err = errPackage
		}
		if err != nil {
			return fmt.Errorf("%s: %w", e.Name, err)
		}
	}
	return nil
}

// tar: Linux's package. Its libraries have second names, links to a file beside them: each is made another name of the same file
// (a hard link, made here, of a file unpacked here), and never a link that could lead anywhere.
func (u *unpacker) tar(t *tar.Reader) error {
	links := map[string]string{}
	for {
		h, err := t.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		name, err := u.name(h.Name)
		if err != nil {
			return err
		}
		switch h.Typeflag {
		case tar.TypeDir:
			err = u.root.MkdirAll(name, 0o700)
		case tar.TypeReg:
			err = u.file(name, t, h.Mode&0o111 != 0)
		case tar.TypeSymlink:
			to := strings.TrimPrefix(h.Linkname, "./")
			if to == "" || to == "." || to == ".." || strings.ContainsAny(to, "/\\") {
				return errPackage
			}
			links[name] = filepath.Join(filepath.Dir(name), to)
		default:
			err = errPackage
		}
		if err != nil {
			return fmt.Errorf("%s: %w", h.Name, err)
		}
	}
	for name, to := range links {
		for hops := 0; links[to] != ""; hops++ {
			if to = links[to]; hops > 5 {
				return errPackage
			}
		}
		if err := u.root.Link(to, name); err != nil {
			return err
		}
	}
	return nil
}
