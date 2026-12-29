// Package auth says which Plex tokens may use the server: the server's own, those on the plex.tv access
// list, and those plex.tv says are the owner's. An unclaimed server lets nobody in.
package auth

import (
	"container/list"
	"context"
	"crypto/sha256"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/plextv"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const (
	// Only refusals are cached. Accepted tokens are kept in the stored state, so that removing one there
	// revokes it from the next request on.
	refusalTTL = time.Minute
	// plex.tv could not be asked, so there is no verdict; this only stops a busy client hammering it.
	unverifiedTTL = 5 * time.Second
	syncCooldown  = 15 * time.Second
	// Anyone who can reach the server can make it look an unknown token up, so what that costs is bounded.
	// The limit on length is generous because Plex issues JWTs.
	unknownTokenMaxLength = 4096
	refusalsMax           = 1000
	limitedAddressesMax   = 1000
	limitWarnInterval     = 10 * time.Minute
)

var (
	// Per address first, so that one address cannot use up what everybody else needs.
	addressLookups = server.BucketLimit{Burst: 10, Refill: 3 * time.Second}
	allLookups     = server.BucketLimit{Burst: 60, Refill: time.Second}
)

// PlexTV is what is asked about a token which is not stored. Both calls store what they learn.
type PlexTV interface {
	SyncSharedTokens(context.Context)
	AdmitOwner(ctx context.Context, token string) plextv.Verdict
}

type hash = [sha256.Size]byte

type refusal struct {
	token hash
	until time.Time
}

// caches is all that is remembered about tokens. It is replaced as a whole, so that a lookup which was
// running then has nowhere to put its answer.
type caches struct {
	refused       map[hash]*list.Element
	order         *list.List // of refusal, oldest first
	lookups       map[hash]chan struct{}
	lastSync      time.Time
	addresses     *server.AddressBuckets
	all           server.Bucket
	lastLimitWarn time.Time
}

func newCaches() *caches {
	return &caches{
		refused: map[hash]*list.Element{}, order: list.New(), lookups: map[hash]chan struct{}{},
		addresses: server.NewAddressBuckets(addressLookups, limitedAddressesMax),
	}
}

// Access decides who may use the server. It is safe for concurrent use.
type Access struct {
	store  *store.Store
	plexTV PlexTV
	log    *slog.Logger

	mu     sync.Mutex
	caches *caches
}

// New returns the access control of the server whose state is in st.
func New(st *store.Store, plexTV PlexTV, log *slog.Logger) *Access {
	return &Access{store: st, plexTV: plexTV, log: log, caches: newCaches()}
}

// Reset forgets every cached verdict, so that nothing of an earlier claim remains.
func (a *Access) Reset() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.caches = newCaches()
}

// stored reports whether a token is one which is let in without asking anyone.
func stored(token string, state store.State) bool {
	return state.Claimed() && token != "" && (token == state.Account.Token ||
		slices.Contains(state.SharedTokens, token) ||
		slices.ContainsFunc(state.OwnerTokens, func(o store.OwnerToken) bool { return o.Token == token }))
}

// Watch returns a report of whether a token which was let in still is. It holds only the token's hash.
func (a *Access) Watch(token string) func() bool {
	want := sha256.Sum256([]byte(token))
	return func() bool {
		state := a.store.State()
		match := func(token string) bool { return sha256.Sum256([]byte(token)) == want }
		return state.Claimed() && (match(state.Account.Token) ||
			slices.ContainsFunc(state.SharedTokens, match) ||
			slices.ContainsFunc(state.OwnerTokens, func(o store.OwnerToken) bool { return match(o.Token) }))
	}
}

// Authenticate reports whether a token may use the server, asking plex.tv about one it does not know.
func (a *Access) Authenticate(ctx context.Context, token, remoteIP string) bool {
	state := a.store.State()
	if token == "" || !state.Claimed() {
		return false
	}
	if stored(token, state) {
		return true
	}
	if len(token) > unknownTokenMaxLength {
		return false
	}
	done := a.lookup(token, remoteIP)
	if done == nil {
		return false
	}
	select {
	case <-done:
	case <-ctx.Done():
		return false
	}
	// Whatever was accepted has been stored; and there may have been an unclaim.
	return stored(token, a.store.State())
}

// lookup returns a channel which is closed when plex.tv has been asked about the token, or nil if it is
// not to be asked. Requests for the same token share one lookup.
func (a *Access) lookup(token, remoteIP string) <-chan struct{} {
	// Keyed by hash, so that tokens are not held on to.
	key := sha256.Sum256([]byte(token))
	a.mu.Lock()
	defer a.mu.Unlock()
	c := a.caches
	now := time.Now()
	if e, ok := c.refused[key]; ok && now.Before(e.Value.(refusal).until) {
		return nil
	}
	if done, ok := c.lookups[key]; ok {
		return done
	}
	// Not remembered when refused here, so that a genuine new device gets in on a later attempt.
	if !a.takeBudget(c, remoteIP, now) {
		return nil
	}
	done := make(chan struct{})
	c.lookups[key] = done
	go a.ask(c, key, token, done)
	return done
}

// takeBudget accounts for one lookup of an unknown token, or says that it may not be made yet. The
// caller holds mu.
func (a *Access) takeBudget(c *caches, address string, now time.Time) bool {
	own := c.addresses.Get(address, now)
	all := c.all.Refill(allLookups, now)
	allowed := own.Left >= 1 && all.Left >= 1
	if allowed {
		own.Left--
		all.Left--
	}
	c.all = all
	c.addresses.Set(address, own)
	if !allowed && now.Sub(c.lastLimitWarn) >= limitWarnInterval {
		c.lastLimitWarn = now
		a.log.Warn("Too many unknown Plex tokens: refusing some without asking plex.tv", "ip", address)
	}
	return allowed
}

// ask runs on its own goroutine, so that a client which gives up does not end the lookup for the others.
func (a *Access) ask(c *caches, key hash, token string, done chan struct{}) {
	defer func() {
		a.mu.Lock()
		delete(c.lookups, key)
		a.mu.Unlock()
		close(done)
	}()
	ctx := context.Background() // plex.tv requests have their own time limits

	// The access list first, which picks up newly signed-in devices.
	a.mu.Lock()
	due := time.Since(c.lastSync) >= syncCooldown
	if due {
		c.lastSync = time.Now()
	}
	a.mu.Unlock()
	if due {
		a.plexTV.SyncSharedTokens(ctx)
		if stored(token, a.store.State()) {
			return
		}
	}

	// Then whether it is the owner's.
	ttl := unverifiedTTL
	switch a.plexTV.AdmitOwner(ctx, token) {
	case plextv.Owner:
		return
	case plextv.NotOwner:
		ttl = refusalTTL
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	c.remember(key, ttl)
}

func (c *caches) remember(key hash, ttl time.Duration) {
	now := time.Now()
	forget := func(e *list.Element) {
		delete(c.refused, c.order.Remove(e).(refusal).token)
	}
	if e, ok := c.refused[key]; ok {
		forget(e)
	}
	if c.order.Len() >= refusalsMax {
		for e := c.order.Front(); e != nil; {
			next := e.Next()
			if !now.Before(e.Value.(refusal).until) {
				forget(e)
			}
			e = next
		}
	}
	for c.order.Len() >= refusalsMax {
		forget(c.order.Front())
	}
	c.refused[key] = c.order.PushBack(refusal{key, now.Add(ttl)})
}
