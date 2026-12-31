package system

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"ossys-helper/internal/helper"
)

// System on Linux, for now: the terminal the app runs in, in place of a window. What is typed there is `yes` or `no` to a
// question, one of the words below, or what the window would say (a line of JSON), whose answer is the state.
type System struct {
	folder string
	app    *helper.App
}

func New(folder string) *System { return &System{folder: folder} }

func (s *System) First() bool             { return true } // (a second one finds the port taken, and says so)
func (s *System) Folder() (string, error) { return folder(s.folder, "ossys-helper") }
func (s *System) Store() (string, error)  { return store(s.folder, "ossys-helper") }
func (s *System) Trouble(why string)      { fmt.Fprintln(os.Stderr, why) }
func (s *System) Listening(port int)      { fmt.Printf("%s listens on 127.0.0.1:%d\n", helper.Name, port) }

// (With no window yet, a start at login could show no question: not offered.)
func (s *System) LoginStart() (bool, bool) { return false, false }
func (s *System) SetLoginStart(bool) error { return errors.New("not on Linux yet") }

func (s *System) look() (st struct {
	Question *struct{ ID, Origin, Browser, Number string }
	Error    string
}) {
	json.Unmarshal([]byte(s.app.Do(`{"do":"state"}`)), &st)
	return
}

func (s *System) Asked() {
	if q := s.look().Question; q != nil {
		fmt.Printf("%s, in %s, asks to use this computer. It shows the number %s. Type yes or no:\n", q.Origin, q.Browser, q.Number)
	}
}

func (s *System) Run(app *helper.App, _ bool) {
	s.app = app
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	lines := make(chan string)
	go func() {
		in := bufio.NewScanner(os.Stdin)
		for in.Scan() {
			lines <- strings.TrimSpace(in.Text())
		}
	}()
	for {
		select {
		case <-stop:
			return
		case line := <-lines:
			switch {
			case line == "quit":
				return
			case line == "yes" || line == "no":
				if q := s.look().Question; q != nil {
					var st struct{ Error string }
					json.Unmarshal([]byte(app.Do(fmt.Sprintf(`{"do":"answer","id":%q,"on":%v}`, q.ID, line == "yes"))), &st)
					fmt.Println(strings.TrimSpace(line + ". " + st.Error))
				} else {
					fmt.Println("Nothing is being asked.")
				}
			case strings.HasPrefix(line, "{"):
				fmt.Println(app.Do(line))
			case line != "":
				fmt.Println(`yes, no, quit, or {"do":"state"} and the like (README.md)`)
			}
		}
	}
}
