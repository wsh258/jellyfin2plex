package auth

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv/plextvtest"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const serverToken = "token-for-claim-first"

type logBuffer struct {
	mu   sync.Mutex
	text strings.Builder
}

func (b *logBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.text.Write(p)
}

func (b *logBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.text.String()
}

type fixture struct {
	*Access
	fake  *plextvtest.Fake
	store *store.Store
	reg   *plextv.Registrar
	log   *logBuffer
}

// newUnclaimed must be called inside a synctest bubble, as must newFixture.
func newUnclaimed(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{fake: plextvtest.New(), log: &logBuffer{}}
	log := logx.New(f.log, slog.LevelInfo)
	st, err := store.Open(t.TempDir(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	f.store = st
	f.reg = plextv.New(plextv.Options{
		Config: config.Config{PlexPort: 32400, AdvertiseIP: "192.168.1.9"}, Store: st, Log: log,
		Transport: f.fake, Unclaimed: func() { f.Reset() },
	})
	f.Access = New(st, f.reg, log)
	t.Cleanup(f.reg.Close)
	return f
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := newUnclaimed(t)
	f.claim(t, "claim-first")
	return f
}

func (f *fixture) claim(t *testing.T, token string) {
	t.Helper()
	if err := f.reg.Claim(context.Background(), token); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) check(token string) bool { return f.from(token, "203.0.113.5") }

func (f *fixture) from(token, address string) bool {
	return f.Authenticate(context.Background(), token, address)
}

// lookups returns a count of the questions about tokens made since now.
func (f *fixture) lookups() func() int {
	before := f.fake.Count("user")
	return func() int { return f.fake.Count("user") - before }
}

func answer(reply plextvtest.Reply) plextvtest.Handler {
	return func(*http.Request, string) plextvtest.Reply { return reply }
}

func TestAnUnclaimedServerLetsNobodyIn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newUnclaimed(t)
		for _, token := range []string{"", "owner-device", "shared-token", serverToken} {
			if f.from(token, "127.0.0.1") || f.Watch(token)() {
				t.Error("let in", token)
			}
		}
		if f.fake.Count("user")+f.fake.Count("accessList") != 0 {
			t.Error("asked plex.tv")
		}
	})
}

func TestWhoIsLetIn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		for _, token := range []string{serverToken, "shared-token"} {
			if !f.check(token) {
				t.Error("refused", token)
			}
		}
		if asked() != 0 {
			t.Error("asked about stored tokens")
		}
		for range 2 {
			if !f.check("owner-device") {
				t.Error("refused the owner")
			}
			if f.check("stranger") || f.check("") {
				t.Error("let in")
			}
		}
		if asked() != 2 {
			t.Error("lookups:", asked())
		}
		if strings.Contains(f.log.String(), "owner-device") || strings.Contains(f.log.String(), "stranger") {
			t.Error("logged a token")
		}
	})
}

func TestANewShareIsPickedUpByTheNextRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		f.fake.On("accessList", answer(plextvtest.Reply{Body: plextvtest.AccessList("friend-token")}))
		if !f.check("friend-token") || asked() != 0 {
			t.Error("refused")
		}
		// Not fetched again within the cooldown.
		lists := f.fake.Count("accessList")
		f.check("stranger-1")
		if f.fake.Count("accessList") != lists {
			t.Error("fetched again")
		}
		time.Sleep(15 * time.Second)
		f.check("stranger-2")
		if f.fake.Count("accessList") != lists+1 {
			t.Error("not fetched")
		}
	})
}

func TestRefusalsAreRememberedForAWhile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		f.check("stranger")
		time.Sleep(59 * time.Second)
		f.check("stranger")
		if asked() != 1 {
			t.Error(asked())
		}
		time.Sleep(time.Second)
		f.check("stranger")
		if asked() != 2 {
			t.Error(asked())
		}

		// No verdict is remembered only briefly.
		f.fake.On("user", answer(plextvtest.Reply{Status: 500}))
		f.check("owner-unlucky")
		f.check("owner-unlucky")
		f.fake.On("user", nil)
		time.Sleep(5 * time.Second)
		if !f.check("owner-unlucky") || asked() != 4 {
			t.Error(asked())
		}
	})
}

func TestRefusalCacheIsBounded(t *testing.T) {
	c := newCaches()
	for i := range refusalsMax + 10 {
		c.remember(hash{byte(i), byte(i >> 8)}, time.Minute)
	}
	if len(c.refused) != refusalsMax || c.order.Len() != refusalsMax {
		t.Error(len(c.refused), c.order.Len())
	}
	if _, ok := c.refused[hash{0}]; ok {
		t.Error("the oldest was kept")
	}
}

func TestOverLongTokensAreRefusedWithoutAsking(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		long := "owner" + strings.Repeat("x", 4092)
		if f.check(long) || asked() != 0 {
			t.Error("asked")
		}
		if !f.check(long[:4096]) {
			t.Error("refused")
		}
	})
}

func TestLookupsAreRationedForEachAddress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		for i := range 30 {
			if f.check(fmt.Sprintf("junk-%d", i)) {
				t.Error("let in")
			}
		}
		if asked() != 10 {
			t.Error(asked())
		}
		if f.check("owner-new-device") || asked() != 10 {
			t.Error("no budget, yet asked")
		}
		if !f.check(serverToken) {
			t.Error("stored tokens need no budget")
		}
		if !f.from("owner-elsewhere", "198.51.100.7") {
			t.Error("other addresses are starved")
		}
		time.Sleep(3 * time.Second)
		if !f.check("owner-new-device") {
			t.Error("a refusal for lack of budget was remembered")
		}
		if strings.Count(f.log.String(), "Too many unknown Plex tokens") != 1 {
			t.Error("warnings")
		}
	})
}

func TestLookupsAreRationedInTotal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		for i := range 100 {
			f.from(fmt.Sprintf("junk-%d", i), fmt.Sprintf("203.0.113.%d", i))
		}
		if asked() != 60 {
			t.Error(asked())
		}
		time.Sleep(time.Second)
		if !f.from("owner-new-device", "198.51.100.7") {
			t.Error("refused")
		}
	})
}

func TestRequestsShareALookupWhichOutlivesAnyOfThem(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		asked := f.lookups()
		release := make(chan struct{})
		f.fake.On("user", func(*http.Request, string) plextvtest.Reply {
			<-release
			return plextvtest.Reply{Body: `{"id":7}`}
		})
		ctx, cancel := context.WithCancel(context.Background())
		first := make(chan bool)
		go func() { first <- f.Authenticate(ctx, "owner-device", "203.0.113.5") }()
		synctest.Wait()
		rest := make(chan bool, 20)
		for range cap(rest) {
			go func() { rest <- f.check("owner-device") }()
		}
		synctest.Wait()
		cancel() // the client which started it has gone
		if <-first {
			t.Error("let in without an answer")
		}
		close(release)
		for range cap(rest) {
			if !<-rest {
				t.Error("refused")
			}
		}
		if asked() != 1 {
			t.Error(asked())
		}
	})
}

func TestUnclaimRevokesEveryTokenAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		tokens := []string{serverToken, "shared-token", "owner-device"}
		for _, token := range tokens {
			if !f.check(token) {
				t.Fatal("refused", token)
			}
		}
		f.check("stranger")
		watching := f.Watch("owner-device")
		f.reg.Unclaim()
		if watching() {
			t.Error("still watched")
		}
		for _, token := range tokens {
			if f.check(token) {
				t.Error("let in", token)
			}
		}

		f.claim(t, "claim-second")
		// plex.tv has forgotten the old server token.
		f.fake.On("user", func(r *http.Request, _ string) plextvtest.Reply {
			if token := r.Header.Get("X-Plex-Token"); token == serverToken || token == "stranger" {
				return plextvtest.Reply{Status: 401}
			}
			return plextvtest.Reply{Body: `{"id":7}`}
		})
		asked := f.lookups()
		if f.check(serverToken) || !f.check("owner-device") {
			t.Error("after reclaiming")
		}
		f.check("stranger")
		if asked() != 3 {
			t.Error("verdicts of the old claim were kept:", asked())
		}
	})
}

func TestAnAnswerWhichArrivesAfterAnUnclaimCountsForNothing(t *testing.T) {
	for _, reply := range []plextvtest.Reply{{Body: `{"id":7}`}, {Status: 401}} {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t)
			release := make(chan struct{})
			f.fake.On("user", func(*http.Request, string) plextvtest.Reply {
				<-release
				return reply
			})
			result := make(chan bool)
			go func() { result <- f.check("owner-late") }()
			synctest.Wait()
			f.reg.Unclaim()
			f.fake.On("user", nil)
			f.claim(t, "claim-second")
			close(release)
			if <-result || len(f.store.State().OwnerTokens) != 0 {
				t.Error("the answer counted")
			}
			if !f.check("owner-late") {
				t.Error("the refusal was remembered")
			}
		})
	}
}

func TestAnEmptyAccessListRevokesAndAFailedFetchChangesNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newUnclaimed(t)
		f.fake.On("accessList", answer(plextvtest.Reply{Body: plextvtest.AccessList("friend-token")}))
		f.claim(t, "claim-first")
		watching := f.Watch("friend-token")
		if !f.check("friend-token") || !watching() {
			t.Fatal("refused")
		}
		failures := []plextvtest.Reply{
			{Body: "<html><body>Error</body></html>"},
			{},
			{Body: `<MediaContainer size="1"><access_token token="x"/>`},
			{Status: 500, Body: "oops"},
			{Status: 503, Body: plextvtest.AccessList()},
			{Status: 429},
			{Status: 401},
			{Err: errors.New("getaddrinfo ENOTFOUND plex.tv")},
		}
		for _, failure := range failures {
			f.fake.On("accessList", answer(failure))
			f.reg.SyncSharedTokens(context.Background())
			if !slices.Equal(f.store.State().SharedTokens, []string{"friend-token"}) || !f.check("friend-token") {
				t.Error("changed by", failure)
			}
		}
		if got := strings.Count(f.log.String(), "keeping the stored one"); got != len(failures) {
			t.Error(got)
		}
		if strings.Contains(f.log.String(), "friend-token") || strings.Contains(f.log.String(), serverToken) {
			t.Error("logged a token")
		}

		f.fake.On("accessList", answer(plextvtest.Reply{Body: plextvtest.AccessList()}))
		f.reg.SyncSharedTokens(context.Background())
		if f.check("friend-token") || watching() || !f.check(serverToken) {
			t.Error("not revoked")
		}
	})
}

func TestAnOwnerTokenDroppedByARecheckIsRefused(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		if !f.check("owner-device") {
			t.Fatal("refused")
		}
		watching := f.Watch("owner-device")
		time.Sleep(25 * time.Hour)
		f.fake.On("user", answer(plextvtest.Reply{Status: 401}))
		f.reg.ReverifyOwnerTokens()
		if watching() || f.check("owner-device") {
			t.Error("still let in")
		}
	})
}
