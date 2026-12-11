// The private exe.dev HTTPS proxy authenticates the visitor and exe-init dials
// loopback inside the guest. T3 owns the browser cookie and WebSocket sessions.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const backend = "http://127.0.0.1:13773"

type proxyPeer struct{}

// A header from another local process is not an exe.dev identity assertion.
// Check the UID of the client side of this established IPv4 loopback connection.
func fromGuestProxy(conn net.Conn) bool {
	peer := conn.RemoteAddr().(*net.TCPAddr)
	local := conn.LocalAddr().(*net.TCPAddr)
	if !peer.IP.Equal(net.IPv4(127, 0, 0, 1)) {
		return false
	}
	sockets, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return false
	}
	client := fmt.Sprintf("0100007F:%04X", peer.Port)
	server := fmt.Sprintf("0100007F:%04X", local.Port)
	for _, line := range strings.Split(string(sockets), "\n") {
		f := strings.Fields(line)
		if len(f) > 7 && f[1] == client && f[2] == server && f[3] == "01" {
			return f[7] == "0"
		}
	}
	return false
}

var client = &http.Client{
	Timeout:       8 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func t3Request(r *http.Request, method, path string, data io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(r.Context(), method, backend+path, data)
	if err != nil {
		return nil, err
	}
	req.Host = r.Host
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Forwarded-Host", r.Host)
	req.Header.Set("User-Agent", r.UserAgent())
	if data == nil {
		req.Header.Set("Cookie", r.Header.Get("Cookie"))
	} else {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "https://"+r.Host)
	}
	return client.Do(req)
}

func browserSession(r *http.Request, userID string) (*http.Cookie, error) {
	resp, err := t3Request(r, "GET", "/api/auth/session", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var session struct {
		Authenticated bool
		Auth          struct{ SessionCookieName string }
	}
	if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&session) != nil || session.Auth.SessionCookieName == "" {
		return nil, errors.New("T3 session check failed")
	}
	if session.Authenticated {
		return nil, nil
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(os.Getenv("HOME"), ".local/bin/t3"),
		"auth", "pairing", "create", "--ttl", "1m", "--label", "exe.dev "+userID, "--json")
	raw, err := cmd.Output()
	if err != nil {
		return nil, errors.New("T3 could not issue a browser grant")
	}
	var grant struct{ Credential string }
	if json.Unmarshal(raw, &grant) != nil || grant.Credential == "" {
		return nil, errors.New("T3 returned an empty browser grant")
	}
	body, _ := json.Marshal(map[string]string{"credential": grant.Credential})
	exchange, err := t3Request(r, "POST", "/api/auth/browser-session", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	defer exchange.Body.Close()
	if exchange.StatusCode == 200 {
		for _, cookie := range exchange.Cookies() {
			if cookie.Name == session.Auth.SessionCookieName && cookie.Value != "" {
				cookie.Secure, cookie.HttpOnly = true, true
				return cookie, nil
			}
		}
	}
	return nil, fmt.Errorf("T3 browser session exchange failed (HTTP %d)", exchange.StatusCode)
}

func main() {
	host := os.Getenv("VM_HOST")
	if host == "" {
		log.Fatal("VM_HOST is required")
	}
	upstream, _ := url.Parse(backend)
	proxy := &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(upstream)
		p.Out.Host = p.In.Host
		p.Out.Header.Set("X-Forwarded-Proto", "https")
		p.Out.Header.Set("X-Forwarded-Host", p.In.Host)
		p.Out.Header.Del("X-ExeDev-UserID")
		p.Out.Header.Del("X-ExeDev-Email")
	}}
	handle := func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && r.URL.Path == "/_agent-vm/ready" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		id := r.Header.Get("X-ExeDev-UserID")
		if r.Context().Value(proxyPeer{}) != true || id == "" || r.Header.Get("X-ExeDev-Email") == "" ||
			(r.Host != host && r.Host != host+":3773") {
			http.Error(w, "Private exe.dev web access required", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && origin != "https://"+r.Host {
			http.Error(w, "Origin does not match this workspace", http.StatusForbidden)
			return
		}
		// Issue the cookie only on a top-level browser navigation. API calls,
		// subresources and sockets continue through T3's own authorization.
		if r.Method == "GET" && r.Header.Get("Sec-Fetch-Mode") == "navigate" && r.Header.Get("Sec-Fetch-Dest") == "document" {
			cookie, err := browserSession(r, id)
			if err != nil {
				log.Printf("Browser sign-in: %v", err)
				http.Error(w, "T3 could not start your browser session. Refresh to retry.", http.StatusServiceUnavailable)
				return
			}
			if cookie != nil {
				http.SetCookie(w, cookie)
				w.Header().Set("Cache-Control", "private, no-store")
			}
			if r.URL.Path == "/pair" {
				http.Redirect(w, r, "/", http.StatusSeeOther)
				return
			}
		}
		proxy.ServeHTTP(w, r)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:3773")
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{
		Handler: http.HandlerFunc(handle), ReadHeaderTimeout: 10 * time.Second,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			return context.WithValue(ctx, proxyPeer{}, fromGuestProxy(conn))
		},
	}
	log.Fatal(server.Serve(listener))
}
