package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/proxy"
	"golang.zx2c4.com/wireguard/conn"
	wg "golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const (
	mullvadDNS = "10.64.0.1"
	// WireGuard renews the handshake about every two minutes while a keepalive is set.
	staleAfter = 200 * time.Second
)

type relay struct {
	IP      string `json:"ip"`
	Pubkey  string `json:"pubkey"`
	UDPPort int    `json:"udpPort"`
	TCPPort int    `json:"tcpPort"` // Mullvad's UDP-over-TCP, for networks that block WireGuard.
}

type tunnel struct {
	relay  relay
	dev    *wg.Device
	net    *netstack.Net
	bridge io.Closer
	done   chan struct{}
	once   sync.Once
}

func (t *tunnel) close() {
	t.once.Do(func() {
		close(t.done)
		t.dev.Close()
		if t.bridge != nil {
			t.bridge.Close()
		}
	})
}

func (t *tunnel) alive() bool {
	select {
	case <-t.done:
		return false
	default:
		return true
	}
}

func (t *tunnel) lastHandshake() time.Time {
	state, err := t.dev.IpcGet()
	if err != nil {
		return time.Time{}
	}
	for s := bufio.NewScanner(strings.NewReader(state)); s.Scan(); {
		if v, ok := strings.CutPrefix(s.Text(), "last_handshake_time_sec="); ok {
			if sec, _ := strconv.ParseInt(v, 10, 64); sec > 0 {
				return time.Unix(sec, 0)
			}
		}
	}
	return time.Time{}
}

// openTunnel returns once the relay has completed a handshake.
func openTunnel(d device, r relay, overTCP bool) (*tunnel, error) {
	ip, err := netip.ParseAddr(r.IP)
	if err != nil {
		return nil, err
	}
	pubkey, err := base64.StdEncoding.DecodeString(r.Pubkey)
	if err != nil || len(pubkey) != 32 {
		return nil, errors.New("bad relay key")
	}
	var addrs []netip.Addr
	for _, a := range d.Addresses {
		addr, err := netip.ParseAddr(a)
		if err != nil {
			return nil, err
		}
		addrs = append(addrs, addr)
	}
	endpoint := netip.AddrPortFrom(ip, uint16(r.UDPPort))
	var bridge io.Closer
	if overTCP {
		if endpoint, bridge, err = bridgeTCP(netip.AddrPortFrom(ip, uint16(r.TCPPort)).String()); err != nil {
			return nil, err
		}
	}
	tun, tnet, err := netstack.CreateNetTUN(addrs, []netip.Addr{netip.MustParseAddr(mullvadDNS)}, 1280)
	if err != nil {
		return nil, err
	}
	dev := wg.NewDevice(tun, conn.NewDefaultBind(), wg.NewLogger(wg.LogLevelSilent, ""))
	t := &tunnel{relay: r, dev: dev, net: tnet, bridge: bridge, done: make(chan struct{})}
	err = dev.IpcSet(fmt.Sprintf(
		"private_key=%s\npublic_key=%s\nendpoint=%s\npersistent_keepalive_interval=25\nallowed_ip=0.0.0.0/0\nallowed_ip=::/0\n",
		hex.EncodeToString(d.PrivateKey), hex.EncodeToString(pubkey), endpoint))
	if err == nil {
		err = dev.Up()
	}
	if err != nil {
		t.close()
		return nil, err
	}
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if !t.lastHandshake().IsZero() {
			return t, nil
		}
	}
	t.close()
	return nil, errors.New("no handshake")
}

// bridgeTCP carries WireGuard datagrams over TCP, each prefixed with its 16-bit length.
func bridgeTCP(addr string) (netip.AddrPort, io.Closer, error) {
	var none netip.AddrPort
	tcp, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return none, nil, err
	}
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		tcp.Close()
		return none, nil, err
	}
	b := closers{tcp, udp}
	peer := make(chan netip.AddrPort, 1)
	go func() {
		defer b.Close()
		buf := make([]byte, 2+65535)
		known := false
		for {
			n, from, err := udp.ReadFromUDPAddrPort(buf[2:])
			if err != nil {
				return
			}
			if !known {
				peer <- from
				known = true
			}
			binary.BigEndian.PutUint16(buf, uint16(n))
			if _, err = tcp.Write(buf[:2+n]); err != nil {
				return
			}
		}
	}()
	go func() {
		defer b.Close()
		r := bufio.NewReader(tcp)
		buf := make([]byte, 65535)
		var size [2]byte
		var to netip.AddrPort
		for {
			if _, err := io.ReadFull(r, size[:]); err != nil {
				return
			}
			n := binary.BigEndian.Uint16(size[:])
			if _, err := io.ReadFull(r, buf[:n]); err != nil {
				return
			}
			if !to.IsValid() {
				to = <-peer // The relay only ever answers, so a datagram has been sent by now.
			}
			udp.WriteToUDPAddrPort(buf[:n], to)
		}
	}()
	return udp.LocalAddr().(*net.UDPAddr).AddrPort(), b, nil
}

type closers []io.Closer

func (c closers) Close() error {
	for _, x := range c {
		x.Close()
	}
	return nil
}

// manager owns the one tunnel and the local ports the browser sends traffic to.
type manager struct {
	tun       *tunnel
	listeners []net.Listener
	onDown    func()
}

func (m *manager) closeListeners() {
	for _, l := range m.listeners {
		l.Close()
	}
	m.listeners = nil
}

func (m *manager) close() {
	m.closeListeners()
	if m.tun != nil {
		m.tun.close()
		m.tun = nil
	}
}

// connect returns local SOCKS5 ports: first the one for all sites, then one per site rule.
func (m *manager) connect(d device, relays []relay, sites [][]string) ([]int, error) {
	m.closeListeners()
	reuse := false
	if m.tun != nil && m.tun.alive() {
		for _, r := range relays {
			reuse = reuse || r == m.tun.relay
		}
	}
	if !reuse {
		m.close()
		for _, r := range relays {
			for _, overTCP := range []bool{false, true} {
				if t, err := openTunnel(d, r, overTCP); err == nil {
					m.tun = t
					go m.watch(t)
					break
				}
			}
			if m.tun != nil {
				break
			}
		}
		if m.tun == nil {
			return nil, codedError("TUNNEL_FAILED")
		}
	}

	dialers := []dialer{m.tun.net.DialContext}
	for _, proxies := range sites {
		dialers = append(dialers, viaProxies(m.tun.net, proxies))
	}
	var ports []int
	for _, dial := range dialers {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		m.listeners = append(m.listeners, l)
		ports = append(ports, l.Addr().(*net.TCPAddr).Port)
		go serveSocks(l, dial)
	}
	return ports, nil
}

// watch reports a dead tunnel, for example after sleep or a network change.
func (m *manager) watch(t *tunnel) {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-t.done:
			return
		case <-tick.C:
			if time.Since(t.lastHandshake()) > staleAfter {
				t.close()
				m.onDown()
				return
			}
		}
	}
}

type dialer func(ctx context.Context, network, addr string) (net.Conn, error)

func (d dialer) DialContext(ctx context.Context, n, a string) (net.Conn, error) { return d(ctx, n, a) }
func (d dialer) Dial(n, a string) (net.Conn, error)                             { return d(context.Background(), n, a) }

// viaProxies leaves from another Mullvad location, through its proxy inside the tunnel.
func viaProxies(tnet *netstack.Net, proxies []string) dialer {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		err := errors.New("no proxies")
		for _, p := range proxies {
			var s proxy.Dialer
			if s, err = proxy.SOCKS5("tcp", p, nil, dialer(tnet.DialContext)); err != nil {
				continue
			}
			attempt, cancel := context.WithTimeout(ctx, 8*time.Second)
			var c net.Conn
			c, err = s.(proxy.ContextDialer).DialContext(attempt, network, addr)
			cancel()
			if err == nil {
				return c, nil
			}
		}
		return nil, err
	}
}
