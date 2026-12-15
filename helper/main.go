// Command helper gives one browser its own Mullvad tunnel. The browser starts it
// through native messaging and it exits with the browser. It changes no system
// network settings and needs no administrator rights.
//
// Started any other way, it installs itself, or uninstalls with the argument "uninstall".
package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"sync"
)

type request struct {
	ID      int        `json:"id"`
	Cmd     string     `json:"cmd"`
	Account string     `json:"account"`
	Relays  []relay    `json:"relays"`
	Sites   [][]string `json:"sites"` // For each site rule, the in-tunnel proxies to try in order.
}

type response struct {
	ID     int    `json:"id,omitempty"`
	Event  string `json:"event,omitempty"`
	Error  string `json:"error,omitempty"`
	Result any    `json:"result,omitempty"`
}

// codedError carries a short code the extension turns into a message.
type codedError string

func (e codedError) Error() string { return string(e) }

var out sync.Mutex

func send(r response) {
	b, _ := json.Marshal(r)
	out.Lock()
	defer out.Unlock()
	binary.Write(os.Stdout, binary.LittleEndian, uint32(len(b)))
	os.Stdout.Write(b)
}

func receive(r io.Reader) (req request, err error) {
	var n uint32
	if err = binary.Read(r, binary.LittleEndian, &n); err != nil {
		return
	}
	if n > 1<<20 {
		return req, errors.New("message too large")
	}
	b := make([]byte, n)
	if _, err = io.ReadFull(r, b); err != nil {
		return
	}
	return req, json.Unmarshal(b, &req)
}

func main() {
	log.SetFlags(0)
	if !isBrowserCall(os.Args[1:]) {
		os.Exit(runSetup(os.Args[1:]))
	}
	requests := make(chan request)
	go func() {
		for {
			req, err := receive(os.Stdin)
			if err != nil {
				os.Exit(0) // The browser closed the pipe.
			}
			requests <- req
		}
	}()

	m := &manager{onDown: func() { send(response{Event: "down"}) }}
	for req := range requests {
		result, err := handle(m, req)
		r := response{ID: req.ID, Result: result}
		if err != nil {
			r.Error = "FAILED"
			var coded codedError
			if errors.As(err, &coded) {
				r.Error = string(coded)
			}
			log.Printf("%s: %v", req.Cmd, err)
		}
		send(r)
	}
}

func handle(m *manager, req request) (any, error) {
	switch req.Cmd {
	case "status":
		_, err := loadDevice()
		return map[string]bool{"loggedIn": err == nil}, nil
	case "login":
		return nil, login(req.Account)
	case "logout":
		m.close()
		return nil, removeDevice()
	case "connect":
		dev, err := loadDevice()
		if err != nil {
			return nil, codedError("NOT_LOGGED_IN")
		}
		ports, err := m.connect(dev, req.Relays, req.Sites)
		return map[string][]int{"ports": ports}, err
	}
	return nil, errors.New("unknown command")
}
