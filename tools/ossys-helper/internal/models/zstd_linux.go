package models

import (
	"io"

	"github.com/klauspost/compress/zstd"
)

// (Ollama's package for Linux is packed so; the one for Windows is a zip.)
func unzstd(r io.Reader) (io.Reader, func(), error) {
	z, err := zstd.NewReader(r, zstd.WithDecoderMaxMemory(1<<30))
	if err != nil {
		return nil, nil, err
	}
	return z, z.Close, nil
}
