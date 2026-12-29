package admin

import (
	"bytes"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/playback"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv/plextvtest"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const testToken = "admin-secret"

type fixture struct {
	handler http.Handler
	fake    *plextvtest.Fake
	reg     *plextv.Registrar
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	st, err := store.Open(t.TempDir(), log)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{PlexServerName: "Test", PlexPort: 32400, AdvertiseIP: "192.168.1.9",
		JellyfinURL: "http://user:hunter2@jellyfin.invalid", JellyfinUsername: "viewer"}
	fake := plextvtest.New()
	reg := plextv.New(plextv.Options{Config: cfg, Store: st, Log: log, Transport: fake})
	t.Cleanup(reg.Close)
	jf := jellyfin.New("http://127.0.0.1:1", "key", "viewer", log) // which does not answer
	return &fixture{New(Options{
		Token: testToken, Config: cfg, Log: log, Store: st, Registrar: reg, Jellyfin: jf,
		Sessions: func() []playback.Activity {
			return []playback.Activity{{Title: "Film", SessionID: "private-id", Mode: playback.DirectPlay}}
		},
		GDMActive: func() bool { return false }, RealCert: func() bool { return false },
	}), fake, reg}
}

// do sends a request; headers are name and value in turn.
func (f *fixture) do(method, path, from string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://admin.local:32401"+path, nil)
	r.RemoteAddr = from + ":1234"
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	return w
}

func (f *fixture) post(path string, headers ...string) *httptest.ResponseRecorder {
	return f.do("POST", path, "10.0.0.1", append([]string{"X-Admin-Token", testToken}, headers...)...)
}

func TestTokenIsRequiredInAHeader(t *testing.T) {
	f := newFixture(t)
	for _, c := range []struct {
		path    string
		headers []string
		want    int
	}{
		{"/api/status", nil, 401},
		{"/api/status", []string{"X-Admin-Token", "wrong"}, 401},
		{"/api/status", []string{"Authorization", "Bearer " + testToken + "x"}, 401},
		{"/api/status?token=" + testToken, nil, 401},
		{"/api/status", []string{"X-Admin-Token", testToken}, 200},
		{"/api/status", []string{"Authorization", "Bearer " + testToken}, 200},
	} {
		if got := f.do("GET", c.path, "10.0.0.1", c.headers...).Code; got != c.want {
			t.Error(c.path, c.headers, got)
		}
	}
	if got := f.do("POST", "/api/unclaim", "10.0.0.1", "Content-Type", "application/json").Code; got != 401 {
		t.Error("unclaim without a token:", got)
	}
	if body := f.do("GET", "/", "10.0.0.1").Body.String(); strings.Contains(body, testToken) {
		t.Error("the page holds the token")
	}
}

func TestPostsRequireJSONAndSameOrigin(t *testing.T) {
	f := newFixture(t)
	const json = "application/json"
	for _, c := range []struct {
		headers []string
		want    int
	}{
		{nil, 415},
		{[]string{"Content-Type", "text/plain"}, 415},
		{[]string{"Content-Type", json, "Origin", "https://evil.example"}, 403},
		{[]string{"Content-Type", json, "Origin", "http://admin.local:32402"}, 403},
		{[]string{"Content-Type", json, "Origin", "null"}, 403},
		{[]string{"Content-Type", json}, 200},
		{[]string{"Content-Type", json + "; charset=utf-8", "Origin", "http://admin.local:32401"}, 200},
	} {
		if got := f.post("/api/unclaim", c.headers...).Code; got != c.want {
			t.Error(c.headers, got)
		}
	}
}

func TestStatusAndActions(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		defer f.reg.Close()
		status := func() string { return f.do("GET", "/api/status", "10.0.0.1", "X-Admin-Token", testToken).Body.String() }

		before := status()
		for _, want := range []string{`"claimed":false`, `"serverName":"Test"`, `"userName":"viewer"`,
			`"assSubtitleMode":""`, `"title":"Film"`, `"lanAddresses":["192.168.1.9"]`} {
			if !strings.Contains(before, want) {
				t.Error("missing", want, "in", before)
			}
		}
		for _, secret := range []string{"hunter2", "private-id", testToken} {
			if strings.Contains(before, secret) {
				t.Error("status holds", secret)
			}
		}

		if w := f.post("/api/pin/start", "Content-Type", "application/json"); w.Code != 200 ||
			!strings.Contains(w.Body.String(), `"code":"pin-code"`) {
			t.Fatal(w.Code, w.Body)
		}
		time.Sleep(10 * time.Second)
		synctest.Wait()
		after := status()
		if !strings.Contains(after, `"claimed":true`) || strings.Contains(after, "token-for-") {
			t.Fatal(after)
		}
		if w := f.post("/api/pin/start", "Content-Type", "application/json"); w.Code != http.StatusConflict {
			t.Error("claimed:", w.Code, w.Body)
		}

		if w := f.post("/api/unclaim", "Content-Type", "application/json"); w.Code != 200 || f.reg.Status().Claimed {
			t.Fatal(w.Code, w.Body)
		}
		f.fake.On("createPIN", func(*http.Request, string) plextvtest.Reply { return plextvtest.Reply{Status: 500} })
		if w := f.post("/api/pin/start", "Content-Type", "application/json"); w.Code != 500 {
			t.Error(w.Code, w.Body)
		}
		for _, path := range []string{"/api/claim", "/api/publish", "/api/settings/playback"} {
			if got := f.post(path, "Content-Type", "application/json").Code; got != 404 {
				t.Error(path, got)
			}
		}
	})
}

func TestPageIsLockedDown(t *testing.T) {
	f := newFixture(t)
	get := func(path string) *httptest.ResponseRecorder { return f.do("GET", path, "10.0.0.1") }
	page, script := get("/").Body.String(), get("/admin.js").Body.String()
	for _, path := range []string{"/", "/admin.js", "/admin.css", "/api/status"} {
		h := get(path).Header()
		for name, want := range map[string]string{
			"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
				"base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
		} {
			if h.Get(name) != want {
				t.Error(path, name, h.Get(name))
			}
		}
	}
	// No inline script or style, which the policy would block, and nothing made from markup.
	for _, forbidden := range []string{`[\s"']on[a-z]+\s*=`, `<script>`, `<style`, `\sstyle=`} {
		if regexp.MustCompile(forbidden).MatchString(page) {
			t.Error("the page has", forbidden)
		}
	}
	if strings.Contains(script, "innerHTML") {
		t.Error("the script uses innerHTML")
	}
	for _, m := range regexp.MustCompile(`(?:\$|showPairs|showRows)\(\s*'([^']+)'`).FindAllStringSubmatch(script, -1) {
		if !strings.Contains(page, `id="`+m[1]+`"`) {
			t.Error("no element", m[1])
		}
	}
	for _, m := range regexp.MustCompile(`<button id="([^"]+)"`).FindAllStringSubmatch(page, -1) {
		if !strings.Contains(script, `$('`+m[1]+`').addEventListener(`) {
			t.Error("not wired:", m[1])
		}
	}
	if got := get("/static/index.html").Code; got != 404 {
		t.Error(got)
	}
}

func TestWrongTokensAreRationedByAddress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		defer f.reg.Close()
		// An unknown action, so that a request which gets past authentication is answered 404.
		attempt := func(from string, headers ...string) *httptest.ResponseRecorder {
			return f.do("GET", "/api/nothing", from, headers...)
		}
		right := []string{"X-Admin-Token", testToken}
		wrong := []string{"Authorization", "Bearer guess"}
		expect := func(want int, from string, headers []string) {
			t.Helper()
			if got := attempt(from, headers...).Code; got != want {
				t.Error(from, headers, got, "want", want)
			}
		}
		for range 30 {
			expect(401, "10.0.0.1", nil)
			expect(404, "10.0.0.1", right)
		}
		for range 10 {
			expect(401, "10.0.0.1", wrong)
		}
		for _, headers := range [][]string{wrong, right} {
			if w := attempt("10.0.0.1", headers...); w.Code != 429 || w.Header().Get("Retry-After") != "6" {
				t.Error(w.Code, w.Header())
			}
		}
		expect(401, "10.0.0.1", nil)
		expect(404, "10.0.0.2", right)
		time.Sleep(6 * time.Second)
		expect(404, "10.0.0.1", right)
		expect(401, "10.0.0.1", wrong)
		expect(429, "10.0.0.1", wrong)
	})
}

func TestResolveToken(t *testing.T) {
	dir := t.TempDir()
	var out bytes.Buffer
	log := logx.New(&out, slog.LevelInfo)
	file := filepath.Join(dir, tokenFile)
	resolve := func(supplied string) string {
		t.Helper()
		out.Reset()
		token, err := ResolveToken(dir, supplied, log)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	mode := func() os.FileMode {
		info, err := os.Stat(file)
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode().Perm()
	}

	first := resolve("")
	if len(first) < 32 || mode() != 0o600 || !strings.Contains(out.String(), first) {
		t.Fatal(first, mode(), out.String())
	}
	if err := os.Chmod(file, 0o644); err != nil {
		t.Fatal(err)
	}
	if resolve("") != first || mode() != 0o600 || !strings.Contains(out.String(), file) ||
		strings.Contains(out.String(), first) {
		t.Error("reuse:", mode(), out.String())
	}
	if resolve("my-own-secret") != "my-own-secret" || strings.Contains(out.String(), "my-own-secret") {
		t.Error("supplied:", out.String())
	}
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if resolve("") == "" {
		t.Error("an empty file gave no token")
	}
}

func TestServerLimits(t *testing.T) {
	s := NewServer(http.NotFoundHandler())
	if s.ReadHeaderTimeout != 30*time.Second || s.ReadTimeout != time.Minute {
		t.Error(s.ReadHeaderTimeout, s.ReadTimeout)
	}
	s.ReadHeaderTimeout, s.ReadTimeout = 200*time.Millisecond, 200*time.Millisecond
	inner, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go s.Serve(Limit(inner))
	defer s.Close()

	dial := func() net.Conn {
		c, err := net.Dial("tcp4", inner.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(5 * time.Second))
		return c
	}
	closed := func(c net.Conn) {
		t.Helper()
		if _, err := io.ReadAll(c); err != nil {
			if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
				t.Error("still open")
			}
		}
	}
	for _, half := range []string{"GET / HTTP/1.1\r\nHost: a", "POST /api/unclaim HTTP/1.1\r\nHost: a\r\nContent-Length: 9\r\n\r\nx"} {
		c := dial()
		io.WriteString(c, half)
		closed(c)
	}

	// With 64 open, the next is closed at once, long before the header timeout.
	s.Close()
	s = NewServer(http.NotFoundHandler())
	inner, err = net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go s.Serve(Limit(inner))
	defer s.Close()
	for range maxConnections {
		io.WriteString(dial(), "G")
	}
	closed(dial())
}
