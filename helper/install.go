package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const hostName = "com.github.ertugrulkutluer.mullvad_unofficial"

// Extensions allowed to start the helper. The ID follows from "key" in extension/manifest.json.
// The Chrome Web Store assigns its own ID, which has to be added here before publishing there.
var extensionIDs = []string{"pniicljmliicejbhenooedeincpfkbgl"}

func appDir() (string, error) {
	dir, err := os.UserConfigDir()
	return filepath.Join(dir, "Mullvad Extension Unofficial"), err
}

// install copies this program into the user's own folder and registers it with their browsers.
func install() error {
	dir, err := appDir()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	name := "helper"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	target := filepath.Join(dir, name)
	if err = copySelf(target); err != nil {
		return err
	}
	origins := []string{}
	for _, id := range extensionIDs {
		origins = append(origins, "chrome-extension://"+id+"/")
	}
	manifest, err := json.MarshalIndent(map[string]any{
		"name":            hostName,
		"description":     "Mullvad Extension Unofficial",
		"path":            target,
		"type":            "stdio",
		"allowed_origins": origins,
	}, "", "  ")
	if err != nil {
		return err
	}
	return register(dir, manifest)
}

func copySelf(target string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	a, errA := os.Stat(self)
	b, errB := os.Stat(target)
	if errA == nil && errB == nil && os.SameFile(a, b) {
		return nil
	}
	in, err := os.Open(self)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := target + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if err = errors.Join(err, out.Close()); err != nil {
		return err
	}
	// Windows can't replace a running program, but it can move it aside.
	os.Remove(target + ".old")
	if err = os.Rename(target, target+".old"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = os.Rename(tmp, target); err != nil {
		return err
	}
	os.Remove(target + ".old")
	return nil
}

func uninstall() error {
	dir, err := appDir()
	if err != nil {
		return err
	}
	return errors.Join(unregister(), removeAll(dir))
}

// isBrowserCall reports whether a browser started us. It passes the extension's address.
func isBrowserCall(args []string) bool {
	for _, a := range args {
		if strings.HasPrefix(a, "chrome-extension://") {
			return true
		}
	}
	return false
}

// runSetup handles every start that is not a browser's, such as a double click.
func runSetup(args []string) int {
	action, done := install, "Installed. Go back to your browser to continue."
	if len(args) > 0 && args[0] == "uninstall" {
		action, done = uninstall, "Uninstalled. You can remove the extension from your browser too."
	}
	quiet := len(args) > 0 && args[len(args)-1] == "--quiet"
	if err := action(); err != nil {
		tell(quiet, fmt.Sprintf("That didn't work: %v", err))
		return 1
	}
	tell(quiet, done)
	return 0
}
