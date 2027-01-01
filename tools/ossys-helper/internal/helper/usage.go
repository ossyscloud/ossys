package helper

// Usage is how busy the computer is now, all of it: shown while a model is at work, and what the job Usage tells.
type Usage struct {
	CPU     int    `json:"cpu"` // in a hundred, of every thread together; -1 until there is something to compare with
	Threads int    `json:"threads"`
	Memory  uint64 `json:"memory"`
	Used    uint64 `json:"used"`
	Cards   []Card `json:"cards"`
}

// Card is one graphics card.
type Card struct {
	Name   string `json:"name"`
	Busy   int    `json:"busy"`
	Memory uint64 `json:"memory"`
	Used   uint64 `json:"used"`
}
