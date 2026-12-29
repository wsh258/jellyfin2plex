package plexapi

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type revocable struct{ revoked atomic.Bool }

func (a *revocable) Authenticate(context.Context, string, string) bool { return true }

func (a *revocable) Watch(string) func() bool { return func() bool { return !a.revoked.Load() } }

func TestEventStreamEndsWhenItsTokenIsRevoked(t *testing.T) {
	auth := &revocable{}
	server := httptest.NewServer(newAPI(t, Options{Auth: auth, EventKeepalive: 20 * time.Millisecond}))
	defer server.Close()
	client := &http.Client{Timeout: 10 * time.Second}

	res, err := client.Get(server.URL + "/:/eventsource/notifications?X-Plex-Token=t")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatal(res.Status, res.Header)
	}
	stream := bufio.NewReader(res.Body)
	var received strings.Builder
	for !strings.Contains(received.String(), ": keepalive\n\n: keepalive\n\n") {
		line, err := stream.ReadString('\n')
		if err != nil {
			t.Fatal(err, received.String())
		}
		received.WriteString(line)
	}
	if !strings.HasPrefix(received.String(), "event: ping\ndata: {}\n\n") {
		t.Error(received.String())
	}
	auth.revoked.Store(true)
	if _, err := io.ReadAll(stream); err != nil {
		t.Error("the stream did not end cleanly:", err)
	}

	refused, err := client.Get(server.URL + "/:/eventsource/notifications?X-Plex-Token=t")
	if err != nil {
		t.Fatal(err)
	}
	refused.Body.Close()
	if refused.StatusCode != http.StatusUnauthorized {
		t.Error(refused.Status)
	}
}

func TestEventStreamNeedsAToken(t *testing.T) {
	if w := do(newAPI(t, Options{}), "GET", "/:/eventsource/notifications"); w.Code != http.StatusUnauthorized {
		t.Error(w.Code)
	}
}

type brokenWriter struct{ *httptest.ResponseRecorder }

func (brokenWriter) FlushError() error { return io.ErrClosedPipe }

func TestAStreamLearnsThatItsClientHasGone(t *testing.T) {
	w := &recorder{ResponseWriter: brokenWriter{httptest.NewRecorder()}}
	if err := http.NewResponseController(w).Flush(); err != io.ErrClosedPipe {
		t.Error(err)
	}
}
