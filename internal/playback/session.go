package playback

import (
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
)

const (
	// idleLimit is how long a session is kept without being asked for anything. It is generous because a
	// paused player which sends no ping makes no requests at all, and an idle session is cheap.
	idleLimit     = 30 * time.Minute
	sweepInterval = time.Minute
	// maxSessions bounds what clients can make the server hold; the least recently used goes first.
	maxSessions = 1000
	maxKey      = 64
	// A longer string from a client is cut before it is kept.
	maxText = 256
)

// State is what a session holds for the protocol it streams by. Close stops whatever it started, such as
// Jellyfin's encoding. It is called once, without any lock held, and a request which stops a session
// waits for it.
type State interface{ Close() }

// shared is a State which can say that another stands for the same upstream stream. The one already held
// is then kept, and the other dropped unclosed, as closing it would end the encoding of both.
type shared interface{ sameStream(State) bool }

// Choice is what was decided when a client asked how to play an item.
type Choice struct {
	ClientID, RatingKey, ItemID, MediaSourceID string
	Decision                                   Decision
	AudioStreamIndex, SubtitleStreamIndex      *int
	AudioRelativeIndex                         int
	SubtitleProfileFormat                      string // the client's profile asked for; "" if none
}

// Activity is what a session is playing, as listed to clients.
type Activity struct {
	SessionID, RatingKey, ItemID, Title string
	ClientID, Product, Platform         string
	State                               string // playing, paused or buffering
	Mode                                string // DirectPlay, HLS or DASH
	PositionMs, DurationMs              int64
	// Provisional marks a listing made from a request for the stream, which may not carry the ID the
	// client's timeline does.
	Provisional bool
}

// Asset is what the unguessable component of a session's URLs stands for.
type Asset struct {
	Key    string // of the session
	ItemID string
	State  State // nil until attached
}

type grant struct {
	token   string
	access  [sha256.Size]byte // of the Plex token it was issued to
	allowed func() bool       // whether that token still is
}

// session is one client's playback of one thing: what was decided, what is streaming it and the token in
// its URLs.
type session struct {
	itemID   string // what asset and state are for
	choice   *Choice
	chosen   uint64 // orders the choices
	activity *Activity
	listed   uint64 // orders the list
	state    State
	asset    *grant
	used     time.Time
	reported *reported // to Jellyfin, until playback stops
}

// reported is how a session's playback was last reported.
type reported struct {
	itemID string
	as     jellyfin.Playback
}

// transcoder is a State for which Jellyfin transcodes.
type transcoder interface {
	transcoding() (clientID, deviceID, playSessionID string)
}

// Sessions are the playback sessions. Any allowed client may see and control every one of them. It is
// safe for concurrent use.
type Sessions struct {
	watch func(token string) func() bool

	mu     sync.Mutex
	byKey  map[string]*session
	assets map[string]string // asset token to session key
	seq    uint64
	done   chan struct{}
	stop   func()
}

// NewSessions returns an empty set which forgets idle sessions until closed. watch reports whether a
// Plex token which was let in still is.
func NewSessions(watch func(token string) func() bool) *Sessions {
	s := &Sessions{
		watch: watch, byKey: map[string]*session{}, assets: map[string]string{}, done: make(chan struct{}),
	}
	s.stop = sync.OnceFunc(func() { close(s.done) })
	go func() {
		ticker := time.NewTicker(sweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-s.done:
				return
			case <-ticker.C:
				s.sweep()
			}
		}
	}()
	return s
}

// SanitizeID keeps what of a session ID may be put in a URL or a response.
func SanitizeID(id string) string {
	clean := strings.Map(func(r rune) rune {
		if r == '_' || r == '-' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' {
			return r
		}
		return -1
	}, id)
	return clean[:min(len(clean), maxKey)]
}

// Key is what a session is held under for the ID a client gave. It is safe to send upstream. Stripping
// characters or cutting to length does not make two IDs into one.
func Key(id string) string {
	key := SanitizeID(id)
	if key == id && id != "" {
		return key
	}
	sum := sha256.Sum256([]byte(id))
	digest := hex.EncodeToString(sum[:8])
	return key[:min(len(key), maxKey-len(digest)-1)] + "-" + digest
}

func clip(s string) string {
	if len(s) <= maxText {
		return s
	}
	return strings.ToValidUTF8(s[:maxText], "")
}

// releases collects what is to be closed once the lock has been let go.
type releases []State

func (r releases) run() {
	for _, state := range r {
		state.Close()
	}
}

// release is the one cleanup of a session: it ends the protocol state and the URLs. The caller holds mu.
func (s *Sessions) release(x *session, out *releases) {
	if x.state != nil {
		*out = append(*out, x.state)
		x.state = nil
	}
	if x.asset != nil {
		delete(s.assets, x.asset.token)
		x.asset = nil
	}
}

func (s *Sessions) end(key string, x *session, out *releases) {
	s.release(x, out)
	delete(s.byKey, key)
}

// open returns the session under a key, making it if need be, and notes its use. The caller holds mu.
func (s *Sessions) open(key string, out *releases) *session {
	x := s.byKey[key]
	if x == nil {
		for len(s.byKey) >= maxSessions {
			oldest := ""
			for k, other := range s.byKey {
				if oldest == "" || other.used.Before(s.byKey[oldest].used) {
					oldest = k
				}
			}
			s.end(oldest, s.byKey[oldest], out)
		}
		x = &session{}
		s.byKey[key] = x
	}
	x.used = time.Now()
	return x
}

// Choose records what was decided for a session. What it is streaming carries on until something else is
// started.
func (s *Sessions) Choose(id string, c Choice) {
	c.ClientID = clip(c.ClientID)
	var out releases
	s.mu.Lock()
	x := s.open(Key(id), &out)
	s.seq++
	x.choice, x.chosen = &c, s.seq
	s.mu.Unlock()
	out.run()
}

// Chosen returns what was decided for a session or, failing that, what was last decided for the client
// and item.
func (s *Sessions) Chosen(id, clientID, ratingKey string) (Choice, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	x := s.byKey[Key(id)]
	if x == nil || x.choice == nil {
		x = nil
		for _, other := range s.byKey {
			c := other.choice
			if c != nil && c.ClientID == clip(clientID) && c.RatingKey == ratingKey &&
				(x == nil || other.chosen > x.chosen) {
				x = other
			}
		}
	}
	if x == nil {
		return Choice{}, false
	}
	x.used = time.Now()
	return *x.choice, true
}

// Playing lists a session, or updates what is listed for it.
func (s *Sessions) Playing(a Activity) {
	key := Key(a.SessionID)
	a.SessionID, a.ClientID = clip(a.SessionID), clip(a.ClientID)
	a.Product, a.Platform = clip(a.Product), clip(a.Platform)
	var out releases
	s.mu.Lock()
	x := s.open(key, &out)
	if x.activity == nil {
		s.seq++
		x.listed = s.seq
	}
	x.activity = &a
	s.mu.Unlock()
	out.run()
}

// Activity returns what is listed for a session.
func (s *Sessions) Activity(id string) (Activity, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	x := s.byKey[Key(id)]
	if x == nil || x.activity == nil {
		return Activity{}, false
	}
	return *x.activity, true
}

// AssetToken returns the unguessable component of a session's URLs, for a request made with the given
// Plex token. A new one is made, and what was streaming released, when the session moves to another item
// or token. It reports false if the token is no longer allowed: ask after any wait on Jellyfin, or a URL
// could be issued which is never revoked.
func (s *Sessions) AssetToken(id, itemID, plexToken string) (string, bool) {
	allowed := s.watch(plexToken)
	if !allowed() {
		return "", false
	}
	access := sha256.Sum256([]byte(plexToken))
	key := Key(id)
	var out releases
	defer func() { out.run() }()
	s.mu.Lock()
	defer s.mu.Unlock()
	x := s.open(key, &out)
	if x.asset == nil || x.itemID != itemID || x.asset.access != access {
		s.release(x, &out)
		var random [16]byte
		rand.Read(random[:])
		x.asset = &grant{hex.EncodeToString(random[:]), access, allowed}
		x.itemID = itemID
		s.assets[x.asset.token] = key
	}
	return x.asset.token, true
}

// Attach gives the session of an asset token its protocol state, closing what it had. If the session has
// gone since the token was issued, the state is closed and it reports false.
func (s *Sessions) Attach(assetToken string, state State) bool {
	var out releases
	s.mu.Lock()
	x := s.byKey[s.assets[assetToken]]
	switch {
	case x == nil:
		out = releases{state}
	case x.state != state:
		if held, ok := x.state.(shared); ok && held.sameStream(state) {
			x.used = time.Now()
			break
		}
		if x.state != nil {
			out = releases{x.state}
		}
		x.state, x.used = state, time.Now()
	}
	s.mu.Unlock()
	out.run()
	return x != nil
}

// Asset returns what an asset token stands for, unless the Plex token it was issued to has been
// withdrawn.
func (s *Sessions) Asset(assetToken string) (Asset, bool) {
	var out releases
	defer func() { out.run() }()
	s.mu.Lock()
	defer s.mu.Unlock()
	key, ok := s.assets[assetToken]
	if !ok {
		return Asset{}, false
	}
	x := s.byKey[key]
	if !x.asset.allowed() {
		s.release(x, &out)
		return Asset{}, false
	}
	x.used = time.Now()
	return Asset{key, x.itemID, x.state}, true
}

// Touch keeps a session from being forgotten as idle.
func (s *Sessions) Touch(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if x := s.byKey[Key(id)]; x != nil {
		x.used = time.Now()
	}
}

// Stop ends what a session is streaming and takes it off the list. What was decided is kept, for a client
// which starts again.
func (s *Sessions) Stop(id string) {
	var out releases
	s.mu.Lock()
	if x := s.byKey[Key(id)]; x != nil {
		s.release(x, &out)
		x.activity = nil
	}
	s.mu.Unlock()
	out.run()
}

// Unlist takes a session off the list, leaving what it is streaming alone.
func (s *Sessions) Unlist(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if x := s.byKey[Key(id)]; x != nil {
		x.activity, x.used = nil, time.Now()
	}
}

// Supersede takes a client's provisional listings of an item off the list, other than that of the session
// given, and returns the latest of them. What they are streaming is left alone.
func (s *Sessions) Supersede(clientID, ratingKey, id string) (Activity, bool) {
	clientID = clip(clientID)
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.byKey[Key(id)]
	var latest Activity
	var listed uint64
	for _, x := range s.byKey {
		a := x.activity
		if x == keep || a == nil || !a.Provisional || a.ClientID != clientID || a.RatingKey != ratingKey {
			continue
		}
		if x.listed > listed {
			latest, listed = *a, x.listed
		}
		x.activity = nil
	}
	return latest, listed > 0
}

// Report returns how to report to Jellyfin what a session is playing: as the transcoding which streams it,
// if there is one, and otherwise as direct play. It also returns the earlier report which this one does not
// replace, if any. last says that playback has stopped.
func (s *Sessions) Report(id, clientID, itemID string, last bool) (jellyfin.Playback, *reported) {
	s.mu.Lock()
	defer s.mu.Unlock()
	x := s.byKey[Key(id)]
	as := jellyfin.Playback{PlaySessionID: Key(id)}
	found := false
	// The stream may belong to another session, as a browser's media requests carry no session identifier.
	var latest time.Time
	for _, other := range s.byKey {
		t, ok := other.state.(transcoder)
		if !ok || other.itemID != itemID {
			continue
		}
		client, deviceID, playSessionID := t.transcoding()
		if other == x || client == clientID && other.used.After(latest) {
			as = jellyfin.Playback{DeviceID: deviceID, PlaySessionID: playSessionID, Transcoding: true}
			found, latest = true, other.used
		}
		if other == x {
			break
		}
	}
	if x == nil {
		return as, nil
	}
	before := x.reported
	// A client may end its stream before saying that it has stopped.
	if last && !found && before != nil && before.itemID == itemID {
		as = before.as
	}
	x.reported = &reported{itemID, as}
	if last {
		x.reported = nil
	}
	if before != nil && before.as.DeviceID == as.DeviceID && before.as.PlaySessionID == as.PlaySessionID {
		before = nil
	}
	return as, before
}

// List returns what is playing, in the order it was first listed.
func (s *Sessions) List() []Activity {
	s.mu.Lock()
	defer s.mu.Unlock()
	var listed []*session
	for _, x := range s.byKey {
		if x.activity != nil {
			listed = append(listed, x)
		}
	}
	slices.SortFunc(listed, func(a, b *session) int { return cmp.Compare(a.listed, b.listed) })
	out := make([]Activity, len(listed))
	for i, x := range listed {
		out[i] = *x.activity
	}
	return out
}

// sweep forgets idle sessions and ends the URLs of withdrawn tokens.
func (s *Sessions) sweep() {
	var out releases
	s.mu.Lock()
	for key, x := range s.byKey {
		switch {
		case time.Since(x.used) > idleLimit:
			s.end(key, x, &out)
		case x.asset != nil && !x.asset.allowed():
			s.release(x, &out)
		}
	}
	s.mu.Unlock()
	out.run()
}

// Close ends every session.
func (s *Sessions) Close() {
	s.stop()
	var out releases
	s.mu.Lock()
	for key, x := range s.byKey {
		s.end(key, x, &out)
	}
	s.mu.Unlock()
	out.run()
}
