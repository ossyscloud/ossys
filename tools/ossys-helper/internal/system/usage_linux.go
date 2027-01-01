package system

import (
	"fmt"
	"os"
	"strings"

	"ossys-helper/internal/helper"
)

func times() (idle, all uint64) {
	text, _ := os.ReadFile("/proc/stat")
	line, _, _ := strings.Cut(string(text), "\n")
	for i, f := range strings.Fields(line) {
		var n uint64
		if i == 0 || i > 8 { // (the guests' times are in the user's already)
			continue
		}
		fmt.Sscan(f, &n)
		all += n
		if i == 4 || i == 5 {
			idle += n
		}
	}
	return
}

func memory() (all, used uint64) {
	text, _ := os.ReadFile("/proc/meminfo")
	var free uint64
	for _, line := range strings.Split(string(text), "\n") {
		var n uint64
		if name, rest, ok := strings.Cut(line, ":"); ok && (name == "MemTotal" || name == "MemAvailable") {
			fmt.Sscan(rest, &n)
			if name == "MemTotal" {
				all = n << 10
			} else {
				free = n << 10
			}
		}
	}
	return all, all - min(all, free)
}

func cards() []helper.Card { return nil } // (on Windows only, for now)
