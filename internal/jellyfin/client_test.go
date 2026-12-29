package jellyfin

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// users serves a user list which can be changed.
func users(t *testing.T, list *string) *httptest.Server {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, *list)
	}))
	t.Cleanup(s.Close)
	return s
}

func TestUserIsLookedForAgain(t *testing.T) {
	list := `[{"Id":"admin-id","Name":"root","Policy":{"IsAdministrator":true}}]`
	c := New(users(t, &list).URL, "key", "later", slog.New(slog.DiscardHandler))
	now := time.Now()
	c.now = func() time.Time { return now }
	if id, err := c.UserID(t.Context()); err == nil || id != "" {
		t.Fatal(id, err)
	}
	list = `[{"Id":"later-id","Name":"Later"}]`
	now = now.Add(61 * time.Second)
	if id, err := c.UserID(t.Context()); err != nil || id != "later-id" {
		t.Fatal(id, err)
	}
}

func TestAdministratorIsWarnedAboutOnce(t *testing.T) {
	for _, admin := range []bool{true, false} {
		list := `[{"Id":"a","Name":"Family","Policy":{"IsAdministrator":` + strconv.FormatBool(admin) + `}}]`
		var out bytes.Buffer
		c := New(users(t, &list).URL, "key", "family", slog.New(slog.NewTextHandler(&out, nil)))
		var wg sync.WaitGroup
		for range 4 {
			wg.Go(func() { c.UserID(t.Context()) })
		}
		wg.Wait()
		want := 0
		if admin {
			want = 1
		}
		if got := strings.Count(out.String(), "non-admin"); got != want {
			t.Errorf("admin %v: %d warnings", admin, got)
		}
	}
}

func TestErrorsCarryNoQueryOrKey(t *testing.T) {
	c := New("http://127.0.0.1:1", "SECRETKEY", "u", slog.New(slog.DiscardHandler))
	var out Items
	err := c.get(t.Context(), "/x", map[string][]string{"SearchTerm": {"private"}}, 0, &out)
	if err == nil || strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), "SECRETKEY") {
		t.Fatal(err)
	}
}

func TestKeyStaysWithItsHost(t *testing.T) {
	var got http.Header
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		io.WriteString(w, "{}")
	}))
	t.Cleanup(other.Close)
	first := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusFound))
	t.Cleanup(first.Close)
	c := New(first.URL, "SECRETKEY", "u", slog.New(slog.DiscardHandler))
	if _, err := c.SystemInfo(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got.Get("X-Emby-Token") != "" || got.Get("Authorization") != "" {
		t.Error("the key was sent on")
	}
}

func TestCacheAndSightingsAreBounded(t *testing.T) {
	var c responses
	now := time.Now()
	body := make([]byte, cacheMaxBytes/8)
	for i := range 20 {
		c.put(strconv.Itoa(i), body, now, time.Minute)
	}
	if c.bytes > cacheMaxBytes || len(c.entries) != 8 {
		t.Error(c.bytes, len(c.entries))
	}
	var s sightings
	for i := range visibleMaxEntries + 1 {
		s.add(strconv.Itoa(i), now)
	}
	if s.has("0", now) || !s.has("1", now) || s.has("1", now.Add(visibleTTL)) {
		t.Error("wrong eviction")
	}
}
