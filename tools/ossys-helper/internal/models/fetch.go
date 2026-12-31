package models

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

// Fetching one file whose size and SHA-256 are known. What has come is kept as <file>.part, so that a fetch that was
// stopped or cut off goes on from there: that part is read again first, as nothing says it is still what it was.

const (
	stall = time.Minute // with nothing coming for so long, the connection is given up
	tries = 5           // in a row that bring nothing
)

var errStopped = errors.New("it was stopped")

// client follows redirects (both places send one on to where they keep their files), but never to plain http.
var client = &http.Client{
	Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DisableCompression: true, ForceAttemptHTTP2: true, TLSHandshakeTimeout: 20 * time.Second, ResponseHeaderTimeout: stall},
	CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) > 5 || (r.URL.Scheme != "https" && via[0].URL.Scheme == "https") {
			return errors.New("it was sent on to somewhere that is not trusted")
		}
		return nil
	},
}

// fetch brings url to the file at `to`. `came` is told how many bytes of it are here.
func fetch(ctx context.Context, url, to string, size int64, sum string, came func(int64)) error {
	part := to + ".part"
	f, err := os.OpenFile(part, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	hash, at := sha256.New(), int64(0)
	again := func() error {
		hash.Reset()
		at = 0
		if err := f.Truncate(0); err != nil {
			return err
		}
		_, err := f.Seek(0, io.SeekStart)
		return err
	}
	buf := make([]byte, 1<<20)
	for {
		n, err := f.Read(buf)
		hash.Write(buf[:n])
		at += int64(n)
		came(min(at, size))
		if ctx.Err() != nil {
			return errStopped
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if at > size {
		if err := again(); err != nil {
			return err
		}
	}
	for left := tries; at < size; {
		was := at
		err := pull(ctx, url, f, hash, &at, size, again, buf, came)
		if ctx.Err() != nil {
			return errStopped
		}
		var disc *os.PathError
		if errors.As(err, &disc) {
			return err // (the disc is full, or gone)
		}
		if at > was {
			left = tries
		} else if left--; left == 0 {
			if err == nil {
				err = errors.New("the connection was cut")
			}
			return fmt.Errorf("it could not be fetched: %w. Press Get again to go on from where it stopped", err)
		}
		if at < size {
			select {
			case <-ctx.Done():
				return errStopped
			case <-time.After(time.Duration(tries-left+1) * time.Second):
			}
		}
	}
	if hex.EncodeToString(hash.Sum(nil)) != sum {
		f.Close()
		os.Remove(part)
		return errors.New("what came is not what this app knows it should be, so it was deleted")
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	return os.Rename(part, to)
}

// pull makes one request for what is still missing, and adds what comes.
func pull(ctx context.Context, url string, f *os.File, hash io.Writer, at *int64, size int64, again func() error, buf []byte, came func(int64)) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	if *at > 0 {
		r.Header.Set("Range", fmt.Sprintf("bytes=%d-", *at))
	}
	a, err := client.Do(r)
	if err != nil {
		return err
	}
	defer a.Body.Close()
	switch {
	case a.StatusCode == http.StatusPartialContent && *at > 0:
		if a.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", *at, size-1, size) {
			return errors.New("the server sent another part than was asked for")
		}
	case a.StatusCode == http.StatusOK:
		if *at > 0 { // (one that does not go on from the middle: from the start)
			if err := again(); err != nil {
				return err
			}
		}
		if a.ContentLength >= 0 && a.ContentLength != size {
			return errors.New("what the server has is not of the size it should be")
		}
	default:
		return fmt.Errorf("the server answered %s", a.Status)
	}
	watch := time.AfterFunc(stall, cancel)
	defer watch.Stop()
	for *at < size {
		n, err := a.Body.Read(buf[:min(int64(len(buf)), size-*at)])
		if n > 0 {
			watch.Reset(stall)
			if _, err := f.Write(buf[:n]); err != nil {
				return err
			}
			hash.Write(buf[:n])
			*at += int64(n)
			came(*at)
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}
