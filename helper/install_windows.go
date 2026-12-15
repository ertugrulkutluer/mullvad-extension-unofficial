package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// Per-user registry keys, so no administrator rights are needed.
var browsers = []string{
	`Software\Google\Chrome`, `Software\BraveSoftware\Brave-Browser`, `Software\Microsoft\Edge`,
	`Software\Chromium`, `Software\Vivaldi`,
}

func register(dir string, manifest []byte) error {
	path := filepath.Join(dir, hostName+".json")
	if err := os.WriteFile(path, manifest, 0o600); err != nil {
		return err
	}
	for _, b := range browsers {
		key, _, err := registry.CreateKey(registry.CURRENT_USER, b+`\NativeMessagingHosts\`+hostName, registry.SET_VALUE)
		if err != nil {
			return err
		}
		err = key.SetStringValue("", path)
		key.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func unregister() error {
	var errs []error
	for _, b := range browsers {
		err := registry.DeleteKey(registry.CURRENT_USER, b+`\NativeMessagingHosts\`+hostName)
		if err != nil && !errors.Is(err, registry.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// removeAll deletes the key file first. A running copy of this program can't delete itself,
// so if that is what is left, Windows removes it at the next restart.
func removeAll(dir string) error {
	if err := removeDevice(); err != nil {
		return err
	}
	err := os.RemoveAll(dir)
	if err == nil {
		return nil
	}
	self, selfErr := os.Executable()
	if selfErr != nil || filepath.Dir(self) != dir {
		return err
	}
	for _, p := range []string{self, dir} {
		if from, err := windows.UTF16PtrFromString(p); err == nil {
			windows.MoveFileEx(from, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
		}
	}
	return nil
}

func tell(quiet bool, message string) {
	fmt.Println(message)
	if quiet {
		return
	}
	text, _ := windows.UTF16PtrFromString(message)
	title, _ := windows.UTF16PtrFromString("Mullvad Extension Unofficial")
	windows.MessageBox(0, text, title, windows.MB_OK|windows.MB_SETFOREGROUND)
}
