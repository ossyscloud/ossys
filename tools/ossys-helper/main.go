// OSSys Helper: does jobs on the user's computer for OSSys, which runs in a browser. See README.md.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"

	"ossys-helper/internal/helper"
	"ossys-helper/internal/models"
	"ossys-helper/internal/network"
	"ossys-helper/internal/system"
	"ossys-helper/internal/usage"
)

// Set by build.sh, from the file `version`, and from OSSys's own: the release this one goes with, as 1.7.
var version, release = "0", ""

func main() {
	port := flag.Int("port", helper.DefaultPort, "the port to listen on, on 127.0.0.1 (OSSys looks for the usual one)")
	folder := flag.String("folder", "", "where the settings are kept, in place of the user's own folder")
	most := flag.Int("max-connections", 32, "the most connections from pages at once")
	background := flag.Bool("background", false, "start as an icon alone, with no window")
	flag.Parse()

	sys := system.New(*folder)
	if !sys.First() { // (another is running, and has been asked to show its window)
		return
	}
	store, err := sys.Store()
	var app *helper.App
	if err == nil {
		language := models.New(version, store)
		language.Cards = func() []helper.Card { return sys.Usage(true).Cards }
		app, err = helper.New(version, *port, *most, sys, network.New(version, func(p int) bool { return p == *port || language.Uses(p) }), language, usage.New(version, sys.Usage))
	}
	if err != nil {
		sys.Trouble(fmt.Sprintf("%s could not start: %v", helper.Name, err))
		os.Exit(1)
	}
	app.Release = release
	ctx, end := context.WithCancel(context.Background())
	go app.Listen(ctx, sys.Listening)
	sys.Run(app, !*background)
	end()
	app.End()
}
