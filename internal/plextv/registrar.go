package plextv

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const (
	publishInterval = 30 * time.Minute
	// Owner tokens are asked about again once a day, a few per cycle: with the most that are stored that is
	// still a full pass in 10 hours.
	ownerRecheckAfter    = 24 * time.Hour
	ownerRechecksAtATime = 5
	ownerTokensMax       = 100
)

// Libraries are what is published about the server.
type Libraries interface {
	Sections(context.Context) []store.Section
}

// NoLibraries publishes none.
type NoLibraries struct{}

// Sections implements Libraries.
func (NoLibraries) Sections(context.Context) []store.Section { return nil }

// Options are what the registrar needs.
type Options struct {
	Config config.Config
	Store  *store.Store
	Log    *slog.Logger

	Libraries Libraries // nil is NoLibraries
	// SetCertificate is given each new certificate to serve.
	SetCertificate func(certPEM, keyPEM string) error
	// Unclaimed is called after the server is unclaimed, to forget what was known about tokens.
	Unclaimed func()
	// Transport is that of the requests to plex.tv; nil is http.DefaultTransport.
	Transport http.RoundTripper
}

var (
	// ErrClaimed refuses a claim of a claimed server.
	ErrClaimed = errors.New("the server is already claimed; unclaim it in the admin page first")
	// ErrCancelled ends a claim which an unclaim overtook.
	ErrCancelled = errors.New("the claim was cancelled because the server was unclaimed")
)

// claimPeriod lasts from one unclaim to the next. Work begun in one cannot take effect in another.
type claimPeriod struct {
	ctx    context.Context
	cancel context.CancelFunc

	present bool // presence has been started; guarded by Registrar.mu
}

// Registrar keeps the server's registration with plex.tv. It is safe for concurrent use.
type Registrar struct {
	options Options
	store   *store.Store
	log     *slog.Logger
	server  *client // as the media server
	app     *client // as an app signing in

	base context.Context
	stop context.CancelFunc
	wg   sync.WaitGroup

	mu     sync.Mutex // also held while the state is changed, so that an unclaim cannot come in between
	period *claimPeriod
	closed bool

	publishedURIs    []string
	lastPublishAt    time.Time
	lastPublishError string

	syncing    bool
	nextSync   chan struct{} // closed when the sync after the running one is done
	rechecking chan struct{}
	// When each owner token was last asked about without a definite answer.
	recheckFailed map[string]time.Time
	certFlight    *certFlight
	pin           *pinLogin
	presence      Presence
	pubsub        *http.Client // for the pubsub streams
}

// New returns a registrar which does nothing until asked or started.
func New(o Options) *Registrar {
	if o.Libraries == nil {
		o.Libraries = NoLibraries{}
	}
	if o.SetCertificate == nil {
		o.SetCertificate = func(string, string) error { return nil }
	}
	if o.Unclaimed == nil {
		o.Unclaimed = func() {}
	}
	state := o.Store.State()
	name := o.Config.PlexServerName
	r := &Registrar{
		options: o, store: o.Store, log: o.Log, recheckFailed: map[string]time.Time{},
		server: newClient(identity{
			product: "Plex Media Server", version: config.ServerVersion, clientID: state.MachineIdentifier,
			deviceName: name, device: "Linux", platform: "Linux", platformVersion: config.Arch(), provides: "server",
		}, o.Transport),
		app: newClient(identity{
			product: "Jellyfin2Plex", version: "1.0.0", clientID: state.ClientIdentifier,
			deviceName: name + " Setup", device: "Web", platform: "Web", platformVersion: "linux",
		}, o.Transport),
	}
	r.pubsub = newPubsubClient(o.Transport)
	r.base, r.stop = context.WithCancel(context.Background())
	r.period = r.newPeriod()
	return r
}

func (r *Registrar) newPeriod() *claimPeriod {
	ctx, cancel := context.WithCancel(r.base)
	return &claimPeriod{ctx: ctx, cancel: cancel}
}

// background runs a task which Close waits for. It reports false, without running it, after Close.
func (r *Registrar) background(task func()) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	r.wg.Go(task)
	return true
}

// current returns the claim period and the state as they are together.
func (r *Registrar) current() (*claimPeriod, store.State) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.period, r.store.State()
}

// commit changes the state, unless there has been an unclaim since the period e. A failure to save is
// logged: the change holds in memory.
func (r *Registrar) commit(e *claimPeriod, change func(*store.State)) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.period != e {
		return false
	}
	r.update(change)
	return true
}

func (r *Registrar) update(change func(*store.State)) {
	if err := r.store.Update(change); err != nil {
		r.log.Error("Failed to save the state", "err", err)
	}
}

// bind returns a context which ends with ctx or with the claim period.
func bind(ctx context.Context, e *claimPeriod) (context.Context, func()) {
	ctx, cancel := context.WithCancel(ctx)
	unregister := context.AfterFunc(e.ctx, cancel)
	if e.ctx.Err() != nil {
		cancel() // AfterFunc runs on its own goroutine
	}
	return ctx, func() { unregister(); cancel() }
}

// Start claims with PLEX_CLAIM if unclaimed, publishes a claimed server and then keeps it up to date, all
// in the background.
func (r *Registrar) Start() { r.background(r.run) }

// Close cancels all work and waits for it to end.
func (r *Registrar) Close() {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	r.stop()
	r.wg.Wait()
}

func (r *Registrar) run() {
	e, state := r.current()
	activated := false
	if !state.Claimed() && r.options.Config.PlexClaim != "" {
		r.log.Info("Claiming the server with PLEX_CLAIM")
		if err := r.Claim(r.base, r.options.Config.PlexClaim); err != nil {
			r.log.Warn("PLEX_CLAIM failed; the server can be claimed from the admin page", "err", err)
		} else {
			activated = true
		}
		e, state = r.current()
	}
	if state.Claimed() {
		if !activated {
			r.activate(e, false)
		}
		r.background(r.ReverifyOwnerTokens)
	}

	ticker := time.NewTicker(publishInterval)
	defer ticker.Stop()
	for {
		select {
		case <-r.base.Done():
			return
		case <-ticker.C:
		}
		if _, state := r.current(); !state.Claimed() {
			continue
		}
		r.background(func() { r.publish(r.base) })
		r.background(func() { r.SyncSharedTokens(r.base) })
		r.background(r.ReverifyOwnerTokens)
		r.background(func() { r.EnsureCertificate(false) })
	}
}

func (r *Registrar) claimable(e *claimPeriod, state store.State) error {
	if state.Claimed() {
		return ErrClaimed
	}
	if r.period != e {
		return ErrCancelled
	}
	return nil
}

// Claim makes the server part of the account which issued the claim token.
func (r *Registrar) Claim(ctx context.Context, claimToken string) error {
	e, _ := r.current()
	return r.claim(ctx, e, claimToken)
}

func (r *Registrar) claim(ctx context.Context, e *claimPeriod, claimToken string) error {
	check := func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.claimable(e, r.store.State())
	}
	if err := check(); err != nil {
		return err
	}
	claimToken = strings.TrimSpace(claimToken)
	if !strings.HasPrefix(claimToken, "claim-") {
		return errors.New(`a claim token starts with "claim-"`)
	}
	ctx, done := bind(ctx, e)
	defer done()
	var owner plexAccount
	token, err := r.server.exchangeClaim(ctx, claimToken)
	if err == nil {
		owner, err = r.server.user(ctx, token)
	}
	if err != nil {
		if e.ctx.Err() != nil && r.base.Err() == nil {
			return ErrCancelled
		}
		return err
	}

	// Checked again: there may have been another claim or an unclaim while waiting on plex.tv.
	r.mu.Lock()
	if err := r.claimable(e, r.store.State()); err != nil {
		r.mu.Unlock()
		return err
	}
	r.update(func(s *store.State) {
		s.Account = store.Account{
			Token:         token,
			OwnerID:       owner.ID,
			OwnerUsername: owner.Username,
			OwnerEmail:    owner.Email,
			OwnerTitle:    cmp.Or(owner.FriendlyName, owner.Title, owner.Username),
			OwnerThumb:    owner.Thumb,
		}
	})
	r.mu.Unlock()
	r.log.Info("Server claimed on plex.tv", "owner", owner.Username, "ownerId", owner.ID)

	// A new claim may be for a different account, whose certificate subject differs.
	r.activate(e, true)
	return nil
}

// Unclaim releases the server from its account. The machine identifier and certificate are kept.
func (r *Registrar) Unclaim() {
	r.mu.Lock()
	r.period.cancel()
	r.period = r.newPeriod()
	if r.pin != nil {
		r.pin.cancel()
		r.pin = nil
	}
	r.update(func(s *store.State) {
		s.Account = store.Account{}
		s.SharedTokens = nil
		s.OwnerTokens = nil
	})
	clear(r.recheckFailed)
	r.publishedURIs, r.lastPublishAt, r.lastPublishError = nil, time.Time{}, ""
	r.presence = Presence{}
	r.mu.Unlock()
	r.options.Unclaimed()
	r.log.Info("Server unclaimed")
}

// activate publishes a claimed server, fetches who may use it and shows it as online. The certificate is requested in the
// background, so that a claim returns soon.
func (r *Registrar) activate(e *claimPeriod, forceCertificate bool) {
	r.publish(e.ctx)
	r.SyncSharedTokens(e.ctx)
	if e.ctx.Err() == nil {
		r.startPresence(e)
		r.background(func() { r.EnsureCertificate(forceCertificate) })
	}
}

// publish tells plex.tv where the server is and what is in it.
func (r *Registrar) publish(ctx context.Context) {
	e, state := r.current()
	if !state.Claimed() {
		return
	}
	ctx, done := bind(ctx, e)
	defer done()
	cfg, token := r.options.Config, state.Account.Token
	ips := config.LANIPs(cfg.AdvertiseIP)
	port := cmp.Or(cfg.AdvertisePort, cfg.PlexPort)
	uris := make([]string, len(ips))
	for i, ip := range ips {
		uris[i] = "http://" + ip + ":" + strconv.Itoa(port)
	}
	_, err := storedLeaf(state.Certificate)
	https := err == nil && state.Certificate.Hash != ""

	err = r.server.publishConnections(ctx, token, uris, publishFlags{https: https})
	r.mu.Lock()
	// Unclaimed while publishing: do not carry on with the old account's token.
	if r.period != e || ctx.Err() != nil {
		r.mu.Unlock()
		return
	}
	if err != nil {
		r.lastPublishError = logx.RedactText(err.Error()) // shown in the admin page
	} else {
		r.publishedURIs, r.lastPublishAt, r.lastPublishError = uris, time.Now(), ""
	}
	r.mu.Unlock()
	if err != nil {
		r.log.Warn("Failed to publish connections to plex.tv", "err", err)
	} else {
		r.log.Info("Published server connections to plex.tv", "uris", uris, "httpsEnabled", https)
	}

	var libraries []library
	for _, s := range r.options.Libraries.Sections(ctx) {
		libraries = append(libraries, library{key: s.ID, kind: string(s.Type), title: s.Title, uniqueName: s.UUID})
	}
	err = r.server.register(ctx, token, registration{
		name: cfg.PlexServerName, port: port, version: config.ServerVersion, addresses: ips, libraries: libraries,
	})
	if err != nil {
		r.log.Warn("servers.xml registration failed (non-fatal)", "err", err)
		return
	}
	r.log.Info("Registered the server with servers.xml", "libraries", len(libraries))
}

// SyncSharedTokens replaces the stored access list with that of plex.tv, and returns when that is done or
// ctx ends. Only one request runs at a time, so that an older answer never overwrites a newer one. A call
// made while one runs may be about a change that request is too early to see, so it shares a further one.
func (r *Registrar) SyncSharedTokens(ctx context.Context) {
	r.mu.Lock()
	var done chan struct{}
	start := false
	switch {
	case r.nextSync != nil:
		done = r.nextSync
	case r.syncing:
		done = make(chan struct{})
		r.nextSync = done
	default:
		done = make(chan struct{})
		r.syncing, start = true, true
	}
	r.mu.Unlock()
	if start && !r.background(func() { r.runSyncs(done) }) {
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
	case <-r.base.Done():
	}
}

func (r *Registrar) runSyncs(done chan struct{}) {
	for done != nil {
		r.fetchSharedTokens()
		close(done)
		r.mu.Lock()
		done, r.nextSync = r.nextSync, nil
		r.syncing = done != nil
		r.mu.Unlock()
	}
}

func (r *Registrar) fetchSharedTokens() {
	e, state := r.current()
	if !state.Claimed() {
		return
	}
	tokens, err := r.server.accessTokens(e.ctx, state.Account.Token)
	if err != nil {
		if e.ctx.Err() == nil {
			r.log.Warn("Failed to sync the shared access list; keeping the stored one", "err", err)
		}
		return
	}
	// Not after an unclaim: the old account's tokens must not come back.
	if r.commit(e, func(s *store.State) { s.SharedTokens = tokens }) {
		r.log.Debug("Synced shared access tokens", "count", len(tokens))
	}
}

// Verdict is what plex.tv says about whose a token is.
type Verdict int

// Only Owner and NotOwner are definite answers.
const (
	Unverified Verdict = iota
	Owner
	NotOwner
)

func (r *Registrar) askOwner(ctx context.Context, token string) (Verdict, plexAccount) {
	account, err := r.server.user(ctx, token)
	if err != nil {
		if refusal, ok := errors.AsType[*Error](err); ok &&
			(refusal.Status == http.StatusUnauthorized || refusal.Status == http.StatusForbidden) {
			return NotOwner, account
		}
		r.log.Debug("Token verification failed", "err", err)
		return Unverified, account
	}
	// Read after waiting: the server may have been unclaimed meanwhile.
	state := r.store.State()
	if !state.Claimed() || state.Account.OwnerID == 0 || account.ID != state.Account.OwnerID {
		return NotOwner, account
	}
	return Owner, account
}

func knownOwnerToken(token string, state store.State) bool {
	return slices.ContainsFunc(state.OwnerTokens, func(o store.OwnerToken) bool { return o.Token == token })
}

// AdmitOwner asks plex.tv whose token this is, and stores it if it is the owner's.
func (r *Registrar) AdmitOwner(ctx context.Context, token string) Verdict {
	e, _ := r.current()
	ctx, done := bind(ctx, e)
	defer done()
	verdict, account := r.askOwner(ctx, token)
	if verdict != Owner {
		return verdict
	}
	added := false
	r.commit(e, func(s *store.State) {
		if knownOwnerToken(token, *s) {
			return
		}
		s.OwnerTokens = append(s.OwnerTokens, store.OwnerToken{Token: token, VerifiedAt: time.Now()})
		s.OwnerTokens = s.OwnerTokens[max(0, len(s.OwnerTokens)-ownerTokensMax):]
		added = true
	})
	if added {
		r.log.Info("Accepted a verified owner device token", "username", account.Username)
	}
	return verdict
}

// ReverifyOwnerTokens asks plex.tv again about owner tokens not confirmed for a day, one at a time, and
// forgets those it definitely no longer accepts as the owner's. A call while one runs waits for it.
func (r *Registrar) ReverifyOwnerTokens() {
	r.mu.Lock()
	if running := r.rechecking; running != nil {
		r.mu.Unlock()
		<-running
		return
	}
	done := make(chan struct{})
	r.rechecking = done
	r.mu.Unlock()

	r.recheckDueTokens()

	r.mu.Lock()
	r.rechecking = nil
	r.mu.Unlock()
	close(done)
}

func (r *Registrar) recheckDueTokens() {
	e, state := r.current()
	if !state.Claimed() || state.Account.OwnerID == 0 {
		return
	}
	now := time.Now()
	var due []store.OwnerToken
	for _, o := range state.OwnerTokens {
		// A time in the future means that the clock has been moved back, so it cannot be relied on.
		if o.Token != state.Account.Token && (o.VerifiedAt.After(now) || now.Sub(o.VerifiedAt) >= ownerRecheckAfter) {
			due = append(due, o)
		}
	}
	// Those which got no answer go to the back, so that they cannot hold up the rest.
	r.mu.Lock()
	slices.SortStableFunc(due, func(a, b store.OwnerToken) int {
		return cmp.Or(r.recheckFailed[a.Token].Compare(r.recheckFailed[b.Token]), a.VerifiedAt.Compare(b.VerifiedAt))
	})
	r.mu.Unlock()

	for _, o := range due[:min(len(due), ownerRechecksAtATime)] {
		verdict, _ := r.askOwner(e.ctx, o.Token)
		r.mu.Lock()
		if r.period != e || e.ctx.Err() != nil {
			r.mu.Unlock()
			return
		}
		if verdict == Unverified {
			// plex.tv is unreachable, failing or limiting us: keep the token and leave the rest for later.
			r.recheckFailed[o.Token] = time.Now()
			r.mu.Unlock()
			r.log.Warn("Could not re-check an owner device token with plex.tv; keeping it and trying again later")
			return
		}
		delete(r.recheckFailed, o.Token)
		// Read after waiting: other tokens may have been added meanwhile.
		r.update(func(s *store.State) {
			same := func(other store.OwnerToken) bool { return other.Token == o.Token }
			if verdict != Owner {
				s.OwnerTokens = slices.DeleteFunc(s.OwnerTokens, same)
			} else if i := slices.IndexFunc(s.OwnerTokens, same); i >= 0 {
				s.OwnerTokens[i].VerifiedAt = time.Now()
			}
		})
		r.mu.Unlock()
		if verdict != Owner {
			r.log.Info("Removed an owner device token which plex.tv no longer accepts as the owner's")
		}
	}
}

// Status is what there is to say about the registration.
type Status struct {
	Claimed           bool      `json:"claimed"`
	MachineIdentifier string    `json:"machineIdentifier"`
	OwnerUsername     string    `json:"ownerUsername,omitempty"`
	OwnerEmail        string    `json:"ownerEmail,omitempty"`
	OwnerTitle        string    `json:"ownerTitle,omitempty"`
	PublishedURIs     []string  `json:"publishedUris"`
	LastPublishAt     time.Time `json:"lastPublishAt,omitzero"`
	LastPublishError  string    `json:"lastPublishError,omitempty"`
	CertificateReady  bool      `json:"certReady"`
	CertificateName   string    `json:"certSubject,omitempty"`
	CertificateExpiry time.Time `json:"certNotAfter,omitzero"`
	LastCSRError      string    `json:"lastCsrError,omitempty"`
	SharedTokenCount  int       `json:"sharedTokenCount"`
	PendingPIN        *PIN      `json:"pendingPin,omitempty"`
	Presence          Presence  `json:"presence"`
}

// Status returns the state of the registration.
func (r *Registrar) Status() Status {
	r.mu.Lock()
	defer r.mu.Unlock()
	state := r.store.State()
	_, err := storedLeaf(state.Certificate)
	status := Status{
		Claimed:           state.Claimed(),
		MachineIdentifier: state.MachineIdentifier,
		OwnerUsername:     state.Account.OwnerUsername,
		OwnerEmail:        state.Account.OwnerEmail,
		OwnerTitle:        state.Account.OwnerTitle,
		PublishedURIs:     slices.Clone(r.publishedURIs),
		LastPublishAt:     r.lastPublishAt,
		LastPublishError:  r.lastPublishError,
		CertificateReady:  err == nil && state.Certificate.Hash != "",
		CertificateName:   state.Certificate.Subject,
		CertificateExpiry: state.Certificate.NotAfter,
		LastCSRError:      state.Certificate.LastCSRError,
		SharedTokenCount:  len(state.SharedTokens),
		Presence:          r.presence,
	}
	if r.pin != nil {
		status.PendingPIN = new(r.pin.PIN)
	}
	return status
}
