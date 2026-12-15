package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Overridden at link time by the browser test.
var apiURL = "https://api.mullvad.net"

// device is everything kept on disk. The account number is never stored.
type device struct {
	PrivateKey []byte   `json:"private_key"`
	Addresses  []string `json:"addresses"`
}

func devicePath() (string, error) {
	dir, err := appDir()
	return filepath.Join(dir, "device.json"), err
}

func loadDevice() (d device, err error) {
	path, err := devicePath()
	if err != nil {
		return
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	if err = json.Unmarshal(b, &d); err == nil && (len(d.PrivateKey) != 32 || len(d.Addresses) == 0) {
		err = errors.New("damaged device file")
	}
	return
}

func removeDevice() error {
	path, err := devicePath()
	if err != nil {
		return err
	}
	if err = os.Remove(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func saveDevice(d device) error {
	path, err := devicePath()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	b, _ := json.Marshal(d)
	tmp := path + ".tmp"
	if err = os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

var accountPattern = regexp.MustCompile(`^\d{10,16}$`)

// login registers this browser as a new device on the Mullvad account.
func login(account string) error {
	account = strings.Join(strings.Fields(account), "")
	if !accountPattern.MatchString(account) {
		return codedError("INVALID_ACCOUNT")
	}
	var token struct {
		AccessToken string `json:"access_token"`
	}
	if err := post("/auth/v1/token", "", map[string]string{"account_number": account}, &token); err != nil {
		return err
	}
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	var created struct {
		IPv4 string `json:"ipv4_address"`
		IPv6 string `json:"ipv6_address"`
	}
	err = post("/accounts/v1/devices", token.AccessToken, map[string]any{
		"pubkey":     base64.StdEncoding.EncodeToString(key.PublicKey().Bytes()),
		"hijack_dns": false,
	}, &created)
	if err != nil {
		return err
	}
	d := device{PrivateKey: key.Bytes()}
	for _, a := range []string{created.IPv4, created.IPv6} {
		if p, err := netip.ParsePrefix(a); err == nil {
			d.Addresses = append(d.Addresses, p.Addr().String())
		}
	}
	if len(d.Addresses) == 0 {
		return errors.New("no address in device response")
	}
	return saveDevice(d)
}

func post(path, token string, body, into any) error {
	b, _ := json.Marshal(body)
	req, err := http.NewRequest("POST", apiURL+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return fmt.Errorf("%w: %v", codedError("API_UNREACHABLE"), err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if res.StatusCode/100 != 2 {
		var e struct {
			Code string `json:"code"`
		}
		if json.Unmarshal(data, &e) == nil && e.Code != "" {
			return codedError(e.Code)
		}
		return fmt.Errorf("API returned %d", res.StatusCode)
	}
	return json.Unmarshal(data, into)
}
