package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestServeIdentityAndStop(t *testing.T) {
	values := map[string]string{
		"JELLYFIN_URL": "http://jf", "JELLYFIN_API_KEY": "key", "JELLYFIN_USERNAME": "viewer",
		"PLEX_PORT": "0", "DATA_DIR": t.TempDir(), "ADMIN_PORT": strconv.Itoa(freePort(t)),
		"ENABLE_GDM": "false",
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	addr := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, func(k string) string { return values[k] }, io.Discard, func(a net.Addr) { addr <- a })
	}()

	var port int
	select {
	case a := <-addr:
		port = a.(*net.TCPAddr).Port
	case err := <-done:
		t.Fatal(err)
	}
	if err := healthcheck(port); err != nil {
		t.Fatal(err)
	}
	for accept, want := range map[string]string{
		"":                 `<MediaContainer size="0" apiVersion="1.2.3" claimed="0" machineIdentifier="`,
		"application/json": `{"MediaContainer":{"size":0,"apiVersion":"1.2.3","claimed":false,`,
	} {
		req, _ := http.NewRequest("GET", "http://127.0.0.1:"+strconv.Itoa(port)+"/identity", nil)
		req.Header.Set("Accept", accept)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if !strings.Contains(string(body), want) {
			t.Errorf("Accept %q: %s", accept, body)
		}
	}
	// The admin page is on its own port, and not on the Plex one.
	for at, want := range map[string]int{values["ADMIN_PORT"]: http.StatusOK, strconv.Itoa(port): http.StatusUnauthorized} {
		res, err := http.Get("http://127.0.0.1:" + at + "/admin.js")
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Error("admin page on", at, res.Status)
		}
	}
	// Unclaimed, so no token gets any further.
	for method, want := range map[string]int{"GET": http.StatusUnauthorized, "OPTIONS": http.StatusOK} {
		req, _ := http.NewRequest(method, "http://127.0.0.1:"+strconv.Itoa(port)+"/library/sections", nil)
		req.Header.Set("X-Plex-Token", "anything")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Error(method, res.Status)
		}
	}
	http.DefaultClient.CloseIdleConnections()

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("did not stop")
	}
	if healthcheck(port) == nil {
		t.Error("healthy after stopping")
	}
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func TestRunRequiresSettings(t *testing.T) {
	err := run(context.Background(), func(string) string { return "" }, io.Discard, nil)
	if err == nil || !strings.Contains(err.Error(), "JELLYFIN_USERNAME") {
		t.Error(err)
	}
}
