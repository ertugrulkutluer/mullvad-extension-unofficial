//go:build darwin || linux

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

// Browser folders, relative to os.UserConfigDir.
var browsers = map[string][]string{
	"darwin": {"Google/Chrome", "BraveSoftware/Brave-Browser", "Microsoft Edge", "Chromium", "Vivaldi"},
	"linux":  {"google-chrome", "BraveSoftware/Brave-Browser", "microsoft-edge", "chromium", "vivaldi"},
}[runtime.GOOS]

func register(_ string, manifest []byte) error {
	config, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	found := false
	for _, b := range browsers {
		if info, err := os.Stat(filepath.Join(config, b)); err != nil || !info.IsDir() {
			continue
		}
		hosts := filepath.Join(config, b, "NativeMessagingHosts")
		if err := os.MkdirAll(hosts, 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(hosts, hostName+".json"), manifest, 0o644); err != nil {
			return err
		}
		found = true
	}
	if !found {
		return errors.New("no supported browser found. Open your browser once, then install again")
	}
	return nil
}

func unregister() error {
	config, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	var errs []error
	for _, b := range browsers {
		err := os.Remove(filepath.Join(config, b, "NativeMessagingHosts", hostName+".json"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func removeAll(dir string) error { return os.RemoveAll(dir) }

func tell(_ bool, message string) { fmt.Println(message) }
