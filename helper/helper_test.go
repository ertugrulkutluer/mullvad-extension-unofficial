package main

import (
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/ertugrulkutluer/mullvad-extension-unofficial/helper/internal/fake"
)

func get(t *testing.T, port int, target string) (string, error) {
	t.Helper()
	p, _ := url.Parse("socks5h://127.0.0.1:" + strconv.Itoa(port))
	tr := &http.Transport{Proxy: http.ProxyURL(p), DisableKeepAlives: true}
	res, err := (&http.Client{Transport: tr, Timeout: 15 * time.Second}).Get(target)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	return string(b), err
}

func tempHome(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("AppData", t.TempDir())
}

func TestInstall(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("writes to the real registry, so the build workflow covers it instead")
	}
	tempHome(t)
	if err := install(); err == nil {
		t.Error("installing without a browser should say so")
	}
	config, _ := os.UserConfigDir()
	browser := filepath.Join(config, browsers[0])
	os.MkdirAll(browser, 0o700)
	for range 2 { // The second time is an update.
		if err := install(); err != nil {
			t.Fatal(err)
		}
	}
	manifest := filepath.Join(browser, "NativeMessagingHosts", hostName+".json")
	if _, err := os.Stat(manifest); err != nil {
		t.Fatal(err)
	}
	dir, _ := appDir()
	if info, err := os.Stat(filepath.Join(dir, "helper")); err != nil || info.Mode().Perm()&0o100 == 0 {
		t.Fatalf("helper: %v %v", info, err)
	}
	if err := uninstall(); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{manifest, dir} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s is left over", p)
		}
	}
}

func TestEndToEnd(t *testing.T) {
	tempHome(t)
	m := fake.Start()
	defer m.Stop()
	apiURL = m.API

	if err := login("1111 1111 1111 1111"); err != codedError("INVALID_ACCOUNT") {
		t.Fatalf("wrong account: %v", err)
	}
	if err := login(" 1234 5678 9012 3456 "); err != nil {
		t.Fatal(err)
	}
	path, _ := devicePath()
	if info, err := os.Stat(path); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("device file: %v %v", info, err)
	}
	d, err := loadDevice()
	if err != nil {
		t.Fatal(err)
	}

	good := relay{IP: "127.0.0.1", Pubkey: m.Pubkey, UDPPort: m.UDPPort, TCPPort: m.TCPPort}
	blocked := good
	blocked.UDPPort = 9 // Nothing answers here, so it has to fall back to TCP.
	for name, r := range map[string]relay{"udp": good, "tcp fallback": blocked} {
		t.Run(name, func(t *testing.T) {
			mgr := &manager{onDown: func() {}}
			defer mgr.close()
			ports, err := mgr.connect(d, []relay{r}, [][]string{{"missing.relays.test:1080", "tokyo.relays.test:1080"}})
			if err != nil {
				t.Fatal(err)
			}
			if got, err := get(t, ports[0], "http://example.test/"); got != "tunnel:example.test" {
				t.Errorf("tunnel: %q %v", got, err)
			}
			if got, err := get(t, ports[1], "http://example.test/"); got != "site-proxy:example.test" {
				t.Errorf("site rule: %q %v", got, err)
			}
			old := mgr.tun
			if _, err := mgr.connect(d, []relay{r}, nil); err != nil || mgr.tun != old {
				t.Errorf("changing site rules should keep the tunnel: %v", err)
			}
			if c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(ports[0])); err == nil {
				c.Close()
				t.Error("old port is still open")
			}
		})
	}

	mgr := &manager{onDown: func() {}}
	dead := relay{IP: "127.0.0.1", Pubkey: m.Pubkey, UDPPort: 9, TCPPort: 1}
	if ports, err := mgr.connect(d, []relay{dead}, nil); err != codedError("TUNNEL_FAILED") || ports != nil {
		t.Errorf("dead relay: %v %v", ports, err)
	}
	if err := removeDevice(); err != nil {
		t.Fatal(err)
	}
	if _, err := loadDevice(); err == nil {
		t.Error("device survived logout")
	}
}
