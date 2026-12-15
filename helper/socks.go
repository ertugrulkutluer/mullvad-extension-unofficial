package main

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"strconv"
	"time"
)

// serveSocks is a SOCKS5 server for CONNECT without authentication, which is all browsers use.
func serveSocks(l net.Listener, dial dialer) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go handleSocks(c, dial)
	}
}

func handleSocks(c net.Conn, dial dialer) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	addr, ok := readSocksTarget(c)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	remote, err := dial(ctx, "tcp", addr)
	cancel()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	if err != nil {
		c.Write([]byte{5, 4, 0, 1, 0, 0, 0, 0, 0, 0})
		return
	}
	defer remote.Close()
	if _, err = c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0}); err != nil {
		return
	}
	c.SetDeadline(time.Time{})

	done := make(chan struct{})
	go func() { pipe(remote, c); close(done) }()
	pipe(c, remote)
	<-done
}

// pipe copies one direction, then passes on the end of stream so the other can finish.
func pipe(dst, src net.Conn) {
	_, err := io.Copy(dst, src)
	if w, ok := dst.(interface{ CloseWrite() error }); ok && err == nil {
		w.CloseWrite()
		return
	}
	dst.Close()
	src.Close()
}

func readSocksTarget(c net.Conn) (string, bool) {
	buf := make([]byte, 256)
	read := func(n int) bool { _, err := io.ReadFull(c, buf[:n]); return err == nil }
	if !read(2) || buf[0] != 5 || !read(int(buf[1])) {
		return "", false
	}
	if _, err := c.Write([]byte{5, 0}); err != nil {
		return "", false
	}
	if !read(4) || buf[1] != 1 {
		return "", false
	}
	var host string
	switch buf[3] {
	case 1, 4:
		n := 4
		if buf[3] == 4 {
			n = 16
		}
		if !read(n) {
			return "", false
		}
		host = net.IP(buf[:n]).String()
	case 3:
		if !read(1) {
			return "", false
		}
		n := int(buf[0])
		if n == 0 || !read(n) {
			return "", false
		}
		host = string(buf[:n])
	default:
		return "", false
	}
	if !read(2) {
		return "", false
	}
	return net.JoinHostPort(host, strconv.Itoa(int(binary.BigEndian.Uint16(buf)))), true
}
