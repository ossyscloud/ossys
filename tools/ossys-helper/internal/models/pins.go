package models

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"runtime"
	"slices"
	"strings"
)

// What is fetched, and nothing else: one release of Ollama and a few models, each pinned here by its SHA-256. What comes
// is checked against these, so that neither the address it came from nor what a name means there today is trusted.

// pack is a release of Ollama for one system, as its makers publish it.
type pack struct {
	version, url, sha256 string
	size, unpacked       int64 // bytes: to fetch, and on the disc
	program              string
}

const release = "https://github.com/ollama/ollama/releases/download/v0.40.26/"

// (The packages for AMD's ROCm and for MLX are separate, and not fetched. These hold NVIDIA's libraries, for older and newer
// drivers, and 10 MB for Vulkan, which other cards go by.)
var packs = map[string]pack{
	"windows/amd64": {"0.40.26", release + "ollama-windows-amd64.zip", "29af00634c3e9122d0c48bc4973b96b5a1fd62ce359b0a25043c36c522bfc891", 1812044673, 2451386241, "ollama.exe"},
	"linux/amd64":   {"0.40.26", release + "ollama-linux-amd64.tar.zst", "af4d3fd9162092b20626fcf1c28903d45fffe4b32a58a10343121467122a802d", 1757318934, 2759385354, "bin/ollama"},
}

var ours = packs[runtime.GOOS+"/"+runtime.GOARCH]

// model is one of those offered. Its manifest, Ollama's list of its files, is kept whole in pinned/, and its files are fetched by
// the digests in it.
type model struct {
	Name     string `json:"name"` // Ollama's
	Title    string `json:"title"`
	Maker    string `json:"maker"`
	Licence  string `json:"licence"`
	Good     string `json:"good"`  // what it is good for
	Needs    string `json:"needs"` // of the computer
	Context  int    `json:"context"`
	Tools    bool   `json:"tools"`
	Pictures bool   `json:"pictures"`
	Size     int64  `json:"size"`
	Main     int    `json:"main"`   // GB of main memory it needs,
	Card     int    `json:"-"`      // GB of a graphics card that it runs well with
	Alone    bool   `json:"alone"`  // or little where the graphics card holds it
	Sparse   bool   `json:"sparse"` // a mixture of experts: a small part is at work at a time, so that it need not all be on the card

	Thinks   bool    `json:"thinks"` // it can think before it answers, when it is asked to
	think    any     // what Ollama is told of thinking first; nil: not to
	levels   []value // how long it may think, where it is made to be told that: `think` is the one as shipped
	draft    int     // words ahead that its own draft layer guesses, to be checked together; 0: none, or left to Ollama (measured: ADR 0201)
	batch    int     // tokens read at a time; 0: as Ollama has it, 512 (measured where most of it is in main memory: ADR 0201)
	digest   string  // SHA-256 of the manifest
	manifest []byte
	words    []byte // the same without the part that looks at pictures, nil if it has none: see wordsAt
	files    []blob
}

type blob struct {
	Digest string `json:"digest"`
	Size   int64  `json:"size"`
}

//go:embed pinned
var pinned embed.FS

const apache = "Apache 2.0: anyone may use it, for any purpose"

// The first is what the app suggests for a card of 8 GB (the larger one's speed is not measured yet); the last is for a
// computer with a great deal of memory. ADR 0201 has why these.
var offered = read([]model{
	{Name: "qwen3.5:9b", Title: "Qwen3.5 9B", Maker: "Alibaba's Qwen team", Licence: apache, Context: 16384, Tools: true, Pictures: true, Main: 12, Card: 8, Alone: true,
		Good:  "Quick on a card of 8 GB, which holds all of it.",
		Needs: "a graphics card of 8 GB, or 12 GB of free main memory and patience", digest: "56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90"},
	{Name: "qwen4:35b-a3b", Title: "Qwen4 35B-A3B", Thinks: true, draft: 2, batch: 2048, Maker: "Alibaba's Qwen team", Licence: apache, Context: 32768, Tools: true, Pictures: true, Main: 48, Card: 8, Sparse: true,
		Good:  "The best answers of these. Most of it stays in main memory, and a small part at a time is at work.",
		Needs: "a graphics card of 8 GB and 48 GB of main memory or more", digest: "2590105c1e3ff8b0af8a47323af2ad954b1d4d547ff93b56ec765f9967d397cd"},
	{Name: "flint-1.1:latest", Title: "Flint 1.1", Thinks: true, batch: 2048, Maker: "Recursive", Licence: apache, Context: 65536, Tools: true, Main: 32, Card: 8, Sparse: true,
		Good:  "For programming: in our trial it wrote more programs that worked at once than Qwen4, when it thought first. Most of it stays in main memory. It takes no pictures.",
		Needs: "a graphics card of 8 GB and 32 GB of main memory or more", digest: "30fdf40783d20f2dff249039dc7e55afa3121e68d82285824b8224b44460de28"},
	{Name: "qwen3.5:4b", Title: "Qwen3.5 4B", Maker: "Alibaba's Qwen team", Licence: apache, Context: 16384, Tools: true, Pictures: true, Main: 8, Card: 6, Alone: true,
		Good:  "The smaller one: for a card of 6 GB, or for a computer without one. A card of 4 GB holds most of it, not all, and it is slower there.",
		Needs: "a graphics card of 6 GB, or 8 GB of free main memory", digest: "d8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04"},
	{Name: "qwen3.5:2b", Title: "Qwen3.5 2B", Maker: "Alibaba's Qwen team", Licence: apache, Context: 16384, Tools: true, Pictures: true, Main: 6, Card: 4, Alone: true,
		Good:  "The smallest, and quick: a card of 4 GB holds all of it. It knows less, and makes more mistakes.",
		Needs: "a graphics card of 4 GB, or 6 GB of free main memory", digest: "0689d44085e06d165161a8a9a1731344278cfb5aade63a3c3dbdb48ab54b130a"},
	{Name: "gpt-oss:120b", Title: "gpt-oss 120B", batch: 2048, Maker: "OpenAI", Licence: "Apache 2.0, with a usage policy beside it that asks you to keep to the law", Context: 32768, Tools: true, Main: 128, Card: 8, Sparse: true,
		Good:  "The largest, for a computer with a great deal of memory. It always thinks before it answers, so its first words take longer. It takes no pictures.",
		Needs: "128 GB of main memory and a graphics card of 8 GB", think: "low", levels: []value{{"low", "Briefly"}, {"medium", "Longer"}, {"high", "Longest"}}, digest: "714d86958b6e870a9320e78126ac1ce3477727a1cd9bf7194b8ace0d84c62fd8"},
})

func read(list []model) []model {
	for i := range list {
		if err := list[i].open(); err != "" {
			panic(list[i].Name + ": " + err)
		}
	}
	return list
}

// open reads the pinned manifest; an answer other than "" is a fault in this program.
func (m *model) open() string {
	text, err := pinned.ReadFile("pinned/" + strings.ReplaceAll(m.Name, ":", "-") + ".json")
	if err != nil {
		return err.Error()
	}
	if sum := sha256.Sum256(text); hex.EncodeToString(sum[:]) != m.digest {
		return "the manifest is not the one pinned"
	}
	var said struct {
		Config blob   `json:"config"`
		Layers []blob `json:"layers"`
	}
	if err := json.Unmarshal(text, &said); err != nil {
		return err.Error()
	}
	m.manifest, m.files = text, append(said.Layers, said.Config)
	var whole map[string]any
	if err := json.Unmarshal(text, &whole); err != nil {
		return err.Error()
	}
	layers := whole["layers"].([]any)
	some := slices.DeleteFunc(slices.Clone(layers), func(l any) bool { return l.(map[string]any)["mediaType"] == "application/vnd.ollama.image.projector" })
	if len(some) < len(layers) {
		whole["layers"] = some
		m.words, _ = json.Marshal(whole)
	}
	for _, f := range m.files {
		if hash, ok := strings.CutPrefix(f.Digest, "sha256:"); !ok || len(hash) != 64 || strings.Trim(hash, "0123456789abcdef") != "" {
			return "a digest that is not one"
		}
		m.Size += f.Size
	}
	return ""
}

func (m *model) family() string { return strings.Split(m.Name, ":")[0] }

func (b blob) hash() string { return strings.TrimPrefix(b.Digest, "sha256:") }

func find(name string) *model {
	for i := range offered {
		if offered[i].Name == name {
			return &offered[i]
		}
	}
	return nil
}
