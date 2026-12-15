// Package fake is a stand-in for Mullvad: the account API, a WireGuard relay that also
// accepts UDP-over-TCP, and the DNS and SOCKS5 services found inside the tunnel.
package fake

import (
	"bufio"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const Account = "1234567890123456"

type Mullvad struct {
	API     string `json:"api"`
	Pubkey  string `json:"pubkey"`
	UDPPort int    `json:"udpPort"`
	TCPPort int    `json:"tcpPort"`
	dev     *device.Device
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func (m *Mullvad) Stop() { m.dev.Close() }

func Start() *Mullvad {
	key := must(ecdh.X25519().GenerateKey(rand.Reader))
	m := &Mullvad{Pubkey: base64.StdEncoding.EncodeToString(key.PublicKey().Bytes())}

	inside := netip.MustParseAddr("10.64.0.1")
	tun, tnet, err := netstack.CreateNetTUN([]netip.Addr{inside}, nil, 1280)
	if err != nil {
		panic(err)
	}
	probe := must(net.ListenPacket("udp4", "127.0.0.1:0"))
	m.UDPPort = probe.LocalAddr().(*net.UDPAddr).Port
	probe.Close()
	m.dev = device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	if err := m.dev.IpcSet(fmt.Sprintf("private_key=%s\nlisten_port=%d\n", hex.EncodeToString(key.Bytes()), m.UDPPort)); err != nil {
		panic(err)
	}
	if err := m.dev.Up(); err != nil {
		panic(err)
	}

	go serveDNS(must(tnet.ListenUDP(&net.UDPAddr{IP: inside.AsSlice(), Port: 53})), inside)
	go http.Serve(must(tnet.ListenTCP(&net.TCPAddr{Port: 80})), echo("tunnel"))
	socks := must(tnet.ListenTCP(&net.TCPAddr{Port: 1080}))
	go func() {
		for {
			c, err := socks.Accept()
			if err != nil {
				return
			}
			go fakeSocks(c)
		}
	}()

	tcp := must(net.Listen("tcp4", "127.0.0.1:0"))
	m.TCPPort = tcp.Addr().(*net.TCPAddr).Port
	go func() {
		for {
			c, err := tcp.Accept()
			if err != nil {
				return
			}
			go unwrapTCP(c, m.UDPPort)
		}
	}()

	m.API = httptest.NewServer(http.HandlerFunc(m.api)).URL
	return m
}

func echo(label string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { fmt.Fprintf(w, "%s:%s", label, r.Host) }
}

func (m *Mullvad) api(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Account string `json:"account_number"`
		Pubkey  string `json:"pubkey"`
	}
	json.NewDecoder(r.Body).Decode(&body)
	switch {
	case r.URL.Path == "/auth/v1/token" && body.Account == Account:
		io.WriteString(w, `{"access_token":"token","expiry":"2099-01-01T00:00:00Z"}`)
	case r.URL.Path == "/auth/v1/token":
		w.WriteHeader(400)
		io.WriteString(w, `{"code":"INVALID_ACCOUNT"}`)
	case r.URL.Path == "/accounts/v1/devices" && r.Header.Get("Authorization") == "Bearer token":
		key := must(base64.StdEncoding.DecodeString(body.Pubkey))
		if err := m.dev.IpcSet(fmt.Sprintf("public_key=%s\nallowed_ip=10.99.0.2/32\n", hex.EncodeToString(key))); err != nil {
			panic(err)
		}
		w.WriteHeader(201)
		io.WriteString(w, `{"ipv4_address":"10.99.0.2/32","ipv6_address":"fc00::2/128"}`)
	default:
		w.WriteHeader(401)
	}
}

// Every name resolves to the fake relay itself, except names starting with "missing".
func serveDNS(c net.PacketConn, ip netip.Addr) {
	buf := make([]byte, 1500)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return
		}
		var q dnsmessage.Message
		if q.Unpack(buf[:n]) != nil || len(q.Questions) != 1 {
			continue
		}
		q.Response, q.RecursionAvailable, q.Additionals = true, true, nil
		if name := q.Questions[0].Name; q.Questions[0].Type == dnsmessage.TypeA && name.String()[:min(7, len(name.String()))] != "missing" {
			q.Answers = []dnsmessage.Resource{{
				Header: dnsmessage.ResourceHeader{Name: name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 1},
				Body:   &dnsmessage.AResource{A: ip.As4()},
			}}
		}
		c.WriteTo(must(q.Pack()), from)
	}
}

func fakeSocks(c net.Conn) {
	defer c.Close()
	r := bufio.NewReader(c)
	head := make([]byte, 2)
	io.ReadFull(r, head)
	r.Discard(int(head[1]))
	c.Write([]byte{5, 0})
	head = make([]byte, 5)
	if _, err := io.ReadFull(r, head); err != nil {
		return
	}
	r.Discard(int(head[4]) + 2)
	c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
	req, err := http.ReadRequest(r)
	if err != nil {
		return
	}
	body := "site-proxy:" + req.Host
	fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
}

func unwrapTCP(c net.Conn, port int) {
	defer c.Close()
	u := must(net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port}))
	defer u.Close()
	go func() {
		buf := make([]byte, 65537)
		for {
			n, err := u.Read(buf[2:])
			if err != nil {
				return
			}
			binary.BigEndian.PutUint16(buf, uint16(n))
			c.Write(buf[:n+2])
		}
	}()
	var size [2]byte
	for {
		if _, err := io.ReadFull(c, size[:]); err != nil {
			return
		}
		buf := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(c, buf); err != nil {
			return
		}
		u.Write(buf)
	}
}
