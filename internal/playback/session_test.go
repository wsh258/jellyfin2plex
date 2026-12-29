package playback

import (
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// tokens stands for those the server allows.
type tokens struct {
	mu      sync.Mutex
	revoked map[string]bool
}

func (a *tokens) watch(token string) func() bool {
	return func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return !a.revoked[token]
	}
}

func (a *tokens) revoke(token string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.revoked = map[string]bool{token: true}
}

type state struct{ closed *int }

func (s state) Close() { *s.closed++ }

func TestKey(t *testing.T) {
	long := strings.Repeat("a", 80)
	if Key("abc-DEF_1") != "abc-DEF_1" {
		t.Error("a clean ID was changed")
	}
	seen := map[string]bool{}
	for _, id := range []string{"a:b", "a.b", "ab", "", long, long + "b"} {
		key := Key(id)
		if len(key) > maxKey || SanitizeID(key) != key || seen[key] {
			t.Errorf("%q: %q", id, key)
		}
		seen[key] = true
	}
}

func TestAssetTokens(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		access := &tokens{}
		s := NewSessions(access.watch)
		defer s.Close()

		first, ok := s.AssetToken("s", "item", "plex-a")
		if !ok || len(first) != 32 {
			t.Fatal(first, ok)
		}
		if again, _ := s.AssetToken("s", "item", "plex-a"); again != first {
			t.Error("the same session, item and token got another URL")
		}
		closed := 0
		if !s.Attach(first, state{&closed}) {
			t.Fatal("not attached")
		}
		if a, ok := s.Asset(first); !ok || a.ItemID != "item" || a.Key != "s" || a.State == nil {
			t.Error(a, ok)
		}

		other, _ := s.AssetToken("s", "item", "plex-b")
		if other == first || closed != 1 {
			t.Error("another Plex token kept the URL or the state", closed)
		}
		if _, ok := s.Asset(first); ok {
			t.Error("the replaced URL still works")
		}
		next, _ := s.AssetToken("s", "next", "plex-b")
		if next == other {
			t.Error("another item kept the URL")
		}

		s.Attach(next, state{&closed})
		access.revoke("plex-b")
		if _, ok := s.Asset(next); ok || closed != 2 {
			t.Error("a withdrawn token kept its URL", closed)
		}
		if _, ok := s.AssetToken("s", "next", "plex-b"); ok {
			t.Error("a withdrawn token got a URL")
		}

		// The sweep finds withdrawn tokens whose URLs are not asked for.
		token, _ := s.AssetToken("t", "item", "plex-c")
		s.Attach(token, state{&closed})
		access.revoke("plex-c")
		time.Sleep(sweepInterval + time.Second)
		synctest.Wait()
		if closed != 3 {
			t.Error("not swept", closed)
		}

		// State for a session which has gone is closed at once.
		token, _ = s.AssetToken("u", "item", "plex-a")
		s.Stop("u")
		if s.Attach(token, state{&closed}) || closed != 4 {
			t.Error("attached to a stopped session", closed)
		}
	})
}

func TestIdleAndStop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewSessions((&tokens{}).watch)
		defer s.Close()
		closed := 0
		for _, id := range []string{"busy", "idle"} {
			s.Choose(id, Choice{ClientID: "c", RatingKey: id})
			s.Playing(Activity{SessionID: id, Mode: HLS})
			token, _ := s.AssetToken(id, "item", "plex")
			s.Attach(token, state{&closed})
		}
		for range 4 {
			time.Sleep(10 * time.Minute)
			s.Touch("busy")
		}
		synctest.Wait()
		if list := s.List(); len(list) != 1 || list[0].SessionID != "busy" || closed != 1 {
			t.Fatal(list, closed)
		}
		if _, ok := s.Chosen("idle", "c", "idle"); ok {
			t.Error("an idle decision was kept")
		}

		s.Unlist("busy")
		if len(s.List()) != 0 || closed != 1 {
			t.Error("unlisting stopped the stream", closed)
		}
		s.Stop("busy")
		if len(s.List()) != 0 || closed != 2 {
			t.Error("not stopped", closed)
		}
		if _, ok := s.Chosen("busy", "", ""); !ok {
			t.Error("stopping forgot what was decided")
		}
	})
}

func TestChosenFallsBackToClientAndItem(t *testing.T) {
	s := NewSessions((&tokens{}).watch)
	defer s.Close()
	s.Choose("one", Choice{ClientID: "c", RatingKey: "1", ItemID: "old"})
	s.Choose("two", Choice{ClientID: "c", RatingKey: "1", ItemID: "new"})
	if c, ok := s.Chosen("one", "c", "1"); !ok || c.ItemID != "old" {
		t.Error("the session's own", c)
	}
	if c, ok := s.Chosen("unknown", "c", "1"); !ok || c.ItemID != "new" {
		t.Error("the latest", c)
	}
	if _, ok := s.Chosen("unknown", "c", "2"); ok {
		t.Error("another item's")
	}
}

func TestSessionsAreBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewSessions((&tokens{}).watch)
		defer s.Close()
		closed := 0
		token, _ := s.AssetToken("oldest", "item", "plex")
		s.Attach(token, state{&closed})
		time.Sleep(time.Second)
		for i := range maxSessions {
			s.Playing(Activity{SessionID: strconv.Itoa(i)})
		}
		if len(s.byKey) != maxSessions || closed != 1 || len(s.assets) != 0 {
			t.Error(len(s.byKey), closed, len(s.assets))
		}
	})
}
