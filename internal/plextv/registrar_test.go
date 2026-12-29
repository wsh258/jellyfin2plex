package plextv_test

import (
	"context"
	"errors"
	"fmt"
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

type libraries []store.Section

func (l libraries) Sections(context.Context) []store.Section { return l }

type fixture struct {
	*plextv.Registrar
	fake      *plextvtest.Fake
	store     *store.Store
	dir       string
	log       *logBuffer
	mu        sync.Mutex
	served    []string // the certificates given to be served
	unclaimed int
}

func (f *fixture) certificates() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.served)
}

// newFixture must be called inside a synctest bubble.
func newFixture(t *testing.T, change ...func(*plextv.Options)) *fixture {
	t.Helper()
	f := &fixture{fake: plextvtest.New(), dir: t.TempDir(), log: &logBuffer{}}
	log := logx.New(f.log, slog.LevelDebug)
	st, err := store.Open(f.dir, log)
	if err != nil {
		t.Fatal(err)
	}
	f.store = st
	options := plextv.Options{
		Config: config.Config{PlexServerName: `Den & "Attic"`, PlexPort: 32400, AdvertisePort: 32400,
			AdvertiseIP: "192.168.1.9"},
		Store: st, Log: log, Transport: f.fake,
		SetCertificate: func(certPEM, _ string) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.served = append(f.served, certPEM)
			return nil
		},
		Unclaimed: func() { f.unclaimed++ },
	}
	for _, c := range change {
		c(&options)
	}
	f.Registrar = plextv.New(options)
	t.Cleanup(f.Close)
	return f
}

func (f *fixture) claim(t *testing.T, token string) {
	t.Helper()
	if err := f.Claim(context.Background(), token); err != nil {
		t.Fatal(err)
	}
}

// gate holds back the answers of a route until released.
func gate(fake *plextvtest.Fake, route string, reply plextvtest.Reply) (release func()) {
	open := make(chan struct{})
	fake.On(route, func(*http.Request, string) plextvtest.Reply {
		<-open
		return reply
	})
	return func() { close(open) }
}

func answer(reply plextvtest.Reply) plextvtest.Handler {
	return func(*http.Request, string) plextvtest.Reply { return reply }
}

func ownerTokens(st *store.Store) []string {
	var tokens []string
	for _, o := range st.State().OwnerTokens {
		tokens = append(tokens, o.Token)
	}
	return tokens
}

func TestClaimPublishesAndFetchesACertificate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t, func(o *plextv.Options) {
			o.Libraries = libraries{{SectionSpec: store.SectionSpec{Type: store.Movie, Title: `A <"Film">`}, ID: 3, UUID: "u-3"}}
		})
		f.claim(t, " claim-first ")
		state := f.store.State()
		if state.Account.Token != "token-for-claim-first" || state.Account.OwnerID != plextvtest.OwnerID ||
			state.Account.OwnerTitle != "owner" || !slices.Equal(state.SharedTokens, []string{"shared-token"}) {
			t.Errorf("state: %+v", state.Account)
		}
		published := f.fake.Requests("publish")[0]
		query := published.URL.Query()
		if query.Get("Connection[][uri]") != "http://192.168.1.9:32400" || query.Get("httpsEnabled") != "0" ||
			published.Header.Get("X-Plex-Token") != "token-for-claim-first" ||
			published.Header.Get("X-Plex-Provides") != "server" || published.URL.Path != "/devices/"+state.MachineIdentifier {
			t.Error("publish:", published.URL, published.Header)
		}
		registered := f.fake.Requests("register")[0]
		for _, want := range []string{`<MediaContainer size="2">`, `name="Den &amp; &quot;Attic&quot;"`,
			`<Directory key="3" type="movie" title="A &lt;&quot;Film&quot;&gt;" uuid="u-3" />`} {
			if !strings.Contains(registered.Body, want) {
				t.Errorf("servers.xml lacks %s:\n%s", want, registered.Body)
			}
		}
		if registered.URL.Query().Get("auth_token") != "token-for-claim-first" || registered.Header.Get("X-Plex-Token") != "" {
			t.Error("register:", registered.URL)
		}

		time.Sleep(10 * time.Second)
		synctest.Wait()
		certificate := f.store.State().Certificate
		if certificate.Hash != plextvtest.CertHash || certificate.Subject != "*."+plextvtest.CertHash+".plex.direct" ||
			f.certificates() != 1 || f.served[0] != certificate.CertPEM || !f.Status().CertificateReady {
			t.Errorf("certificate: %q %q %d", certificate.Hash, certificate.LastCSRError, f.certificates())
		}
		upload := f.fake.Requests("certUpload")[0]
		if upload.URL.Query().Get("reason") != "missing" || !strings.Contains(upload.Body, `name="file"`+"\r\n") {
			t.Error("upload:", upload.URL, upload.Body)
		}
		last := f.fake.Requests("publish")
		if last[len(last)-1].URL.Query().Get("httpsEnabled") != "1" {
			t.Error("not published again with HTTPS")
		}
		for _, secret := range []string{"token-for-", "shared-token", "claim-first", "PRIVATE KEY"} {
			if strings.Contains(f.log.String(), secret) {
				t.Error("logged", secret)
			}
		}
	})
}

func TestAClaimedServerRefusesToBeClaimedAgain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.claim(t, "claim-first")
		if err := f.Claim(context.Background(), "claim-second"); !errors.Is(err, plextv.ErrClaimed) {
			t.Error(err)
		}
		if _, err := f.StartPINLogin(context.Background()); !errors.Is(err, plextv.ErrClaimed) {
			t.Error(err)
		}
		if f.store.State().Account.Token != "token-for-claim-first" || f.fake.Count("exchange") != 1 ||
			f.fake.Count("createPIN") != 0 {
			t.Error("claimed again")
		}
	})
}

func TestClaimTokenIsChecked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		if f.Claim(context.Background(), "not-a-claim") == nil || f.fake.Count("exchange") != 0 {
			t.Error("sent to plex.tv")
		}
	})
}

func TestPINLogin(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		pin, err := f.StartPINLogin(context.Background())
		if err != nil || pin.Status != plextv.PINWaiting || !strings.Contains(pin.AuthURL, "code=pin-code") {
			t.Fatal(pin, err)
		}
		time.Sleep(3 * time.Second)
		synctest.Wait()
		if status := f.Status(); !status.Claimed || status.PendingPIN.Status != plextv.PINClaimed {
			t.Error(status.PendingPIN)
		}
		if got := f.fake.Requests("claimToken")[0].Header.Get("X-Plex-Token"); got != "owner-signing-in" {
			t.Error(got)
		}
		if f.fake.Requests("createPIN")[0].Header.Get("X-Plex-Product") != "Jellyfin2Plex" ||
			f.fake.Requests("exchange")[0].Header.Get("X-Plex-Product") != "Plex Media Server" {
			t.Error("wrong identities")
		}
	})
}

func TestPINLoginExpires(t *testing.T) {
	for _, c := range []struct {
		reply plextvtest.Reply
		after time.Duration
	}{
		{plextvtest.Reply{Status: 404}, 3 * time.Second},
		{plextvtest.Reply{Body: `{"id":1,"code":"pin-code","authToken":null}`}, 6 * time.Minute},
	} {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t)
			f.fake.On("checkPIN", answer(c.reply))
			if _, err := f.StartPINLogin(context.Background()); err != nil {
				t.Fatal(err)
			}
			time.Sleep(c.after)
			synctest.Wait()
			checks := f.fake.Count("checkPIN")
			time.Sleep(time.Minute)
			if status := f.Status(); status.PendingPIN.Status != plextv.PINExpired || f.fake.Count("checkPIN") != checks {
				t.Error(status.PendingPIN, checks)
			}
		})
	}
}

func TestAPINWhichCompletesLateCannotReplaceOrRestoreAClaim(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		if _, err := f.StartPINLogin(context.Background()); err != nil {
			t.Fatal(err)
		}
		f.claim(t, "claim-manual")
		time.Sleep(3 * time.Second)
		synctest.Wait()
		if f.store.State().Account.Token != "token-for-claim-manual" || f.Status().PendingPIN.Status != plextv.PINError ||
			f.fake.Count("exchange") != 1 {
			t.Error(f.Status().PendingPIN)
		}

		// Unclaimed while the PIN check is waiting on plex.tv.
		f.Unclaim()
		release := gate(f.fake, "checkPIN", plextvtest.Reply{Body: `{"id":1,"code":"c","authToken":"owner-late"}`})
		if _, err := f.StartPINLogin(context.Background()); err != nil {
			t.Fatal(err)
		}
		time.Sleep(3 * time.Second)
		f.Unclaim()
		release()
		synctest.Wait()
		if f.store.State().Claimed() || f.fake.Count("exchange") != 1 || f.Status().PendingPIN != nil {
			t.Error("restored a claim")
		}
	})
}

func TestAClaimInProgressIsDroppedByAnUnclaim(t *testing.T) {
	for _, route := range []string{"exchange", "user"} {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t)
			body := `<authentication-token>token-for-claim-slow</authentication-token>`
			if route == "user" {
				body = `{"id":7}`
			}
			release := gate(f.fake, route, plextvtest.Reply{Body: body})
			result := make(chan error)
			go func() { result <- f.Claim(context.Background(), "claim-slow") }()
			synctest.Wait()
			f.Unclaim()
			release()
			if err := <-result; !errors.Is(err, plextv.ErrCancelled) {
				t.Error(err)
			}
			if f.store.State().Claimed() {
				t.Error("claimed")
			}
		})
	}
}

func TestUnclaimClearsTheClaimAndANewOneForcesACertificate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		machine := f.store.State().MachineIdentifier
		f.claim(t, "claim-first")
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if f.AdmitOwner(context.Background(), "owner-device") != plextv.Owner {
			t.Fatal("not the owner")
		}
		certificate := f.store.State().Certificate.CertPEM

		f.Unclaim()
		reopened, err := store.Open(f.dir, logx.New(f.log, slog.LevelInfo))
		if err != nil {
			t.Fatal(err)
		}
		state := reopened.State()
		if state.Claimed() || state.Account != (store.Account{}) || len(state.SharedTokens) != 0 ||
			len(state.OwnerTokens) != 0 || state.MachineIdentifier != machine || state.Certificate.CertPEM != certificate {
			t.Errorf("after unclaim: %+v", state.Account)
		}
		if f.unclaimed != 1 || len(f.Status().PublishedURIs) != 0 {
			t.Error("not forgotten")
		}

		// The new account may have another certificate subject, and the last request was just now.
		f.claim(t, "claim-second")
		time.Sleep(10 * time.Second)
		synctest.Wait()
		uploads := f.fake.Requests("certUpload")
		if len(uploads) != 2 || uploads[1].Header.Get("X-Plex-Token") != "token-for-claim-second" ||
			uploads[1].URL.Query().Get("reason") != "expiring" {
			t.Error(len(uploads))
		}
	})
}

func TestACertificateAskedForBeforeAnUnclaimIsNotKept(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		release := gate(f.fake, "certSubject", plextvtest.Reply{Body: `<certificate commonName="*.aaaa.plex.direct"/>`})
		f.claim(t, "claim-first")
		synctest.Wait()
		f.Unclaim()
		release()
		time.Sleep(time.Minute)
		synctest.Wait()
		if state := f.store.State(); state.Certificate.CertPEM != "" || state.Certificate.LastCSRError != "" ||
			f.certificates() != 0 {
			t.Errorf("%+v", state.Certificate.LastCSRError)
		}
	})
}

func TestAccessTokensFetchedBeforeAnUnclaimAreDiscarded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.claim(t, "claim-first")
		release := gate(f.fake, "accessList", plextvtest.Reply{Body: plextvtest.AccessList("old-token")})
		done := make(chan struct{})
		go func() { f.SyncSharedTokens(context.Background()); close(done) }()
		synctest.Wait()
		f.Unclaim()
		release()
		<-done
		if tokens := f.store.State().SharedTokens; len(tokens) != 0 {
			t.Error(tokens)
		}
	})
}

func TestSyncsRunOneAtATimeAndTheNewestAnswerWins(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.claim(t, "claim-first")
		before := f.fake.Count("accessList")
		asked := func() int { return f.fake.Count("accessList") - before }
		answers := make(chan string)
		f.fake.On("accessList", func(*http.Request, string) plextvtest.Reply {
			return plextvtest.Reply{Body: plextvtest.AccessList(<-answers)}
		})

		var done sync.WaitGroup
		sync := func() {
			done.Go(func() { f.SyncSharedTokens(context.Background()) })
			synctest.Wait()
		}
		sync()
		// These come too late for the running request to be trusted with them: they share one more.
		sync()
		sync()
		sync()
		if asked() != 1 {
			t.Fatal(asked())
		}
		answers <- "old-token"
		synctest.Wait()
		if asked() != 2 {
			t.Fatal(asked())
		}
		answers <- "new-token"
		done.Wait()
		if tokens := f.store.State().SharedTokens; !slices.Equal(tokens, []string{"new-token"}) || asked() != 2 {
			t.Error(tokens, asked())
		}

		// Idle again, so the next one is fetched straight away.
		sync()
		if asked() != 3 {
			t.Error(asked())
		}
		answers <- "last-token"
		done.Wait()
	})
}

// recheckFixture is claimed, with the given owner tokens due for a check.
func recheckFixture(t *testing.T, tokens ...string) *fixture {
	f := newFixture(t)
	f.claim(t, "claim-first")
	time.Sleep(time.Minute) // the certificate
	err := f.store.Update(func(s *store.State) {
		for _, token := range tokens {
			s.OwnerTokens = append(s.OwnerTokens, store.OwnerToken{Token: token})
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func asked(f *fixture, since int) []string {
	var tokens []string
	for _, r := range f.fake.Requests("user")[since:] {
		tokens = append(tokens, r.Header.Get("X-Plex-Token"))
	}
	return tokens
}

func TestOwnerTokensAreDroppedOnlyOnADefiniteAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := recheckFixture(t)
		ctx := context.Background()
		if f.AdmitOwner(ctx, "owner-device") != plextv.Owner {
			t.Fatal("not the owner")
		}
		recheck := func(reply plextvtest.Reply) int {
			f.fake.On("user", answer(reply))
			before := f.fake.Count("user")
			f.ReverifyOwnerTokens()
			return f.fake.Count("user") - before
		}
		owner := plextvtest.Reply{Body: `{"id":7}`}

		time.Sleep(23 * time.Hour)
		if recheck(owner) != 0 {
			t.Error("asked too soon")
		}
		time.Sleep(time.Hour)
		for _, reply := range []plextvtest.Reply{
			{Status: 500}, {Status: 429}, {Body: "<html>captive portal</html>"}, {Body: `{}`},
			{Err: errors.New("getaddrinfo ENOTFOUND plex.tv")},
		} {
			if recheck(reply) != 1 || !slices.Equal(ownerTokens(f.store), []string{"owner-device"}) {
				t.Error("dropped on", reply)
			}
		}
		if !strings.Contains(f.log.String(), "Could not re-check an owner device token") {
			t.Error("not warned")
		}
		if recheck(owner) != 1 || time.Since(f.store.State().OwnerTokens[0].VerifiedAt) != 0 || recheck(owner) != 0 {
			t.Error("not confirmed")
		}

		for _, reply := range []plextvtest.Reply{{Status: 401}, {Status: 403}, {Body: `{"id":8}`}} {
			f.fake.On("user", nil)
			f.AdmitOwner(ctx, "owner-device")
			time.Sleep(25 * time.Hour)
			if recheck(reply) != 1 || len(ownerTokens(f.store)) != 0 {
				t.Error("kept on", reply)
			}
		}
		if strings.Contains(f.log.String(), "owner-device") {
			t.Error("logged a token")
		}
	})
}

func TestOwnerRechecksGoAFewAtATimeFromStartUpAndTheTimer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var tokens []string
		for i := range 12 {
			tokens = append(tokens, fmt.Sprintf("owner-%d", i))
		}
		f := recheckFixture(t, append(slices.Clone(tokens), "token-for-claim-first")...)
		since := f.fake.Count("user")
		var running, most int
		var mu sync.Mutex
		f.fake.On("user", func(*http.Request, string) plextvtest.Reply {
			mu.Lock()
			running++
			most = max(most, running)
			mu.Unlock()
			time.Sleep(time.Millisecond)
			mu.Lock()
			running--
			mu.Unlock()
			return plextvtest.Reply{Body: `{"id":7}`}
		})

		f.Start()
		time.Sleep(time.Second)
		if got := asked(f, since); !slices.Equal(got, tokens[:5]) {
			t.Fatal(got)
		}
		for _, expected := range []int{10, 12, 12} {
			time.Sleep(30 * time.Minute)
			synctest.Wait()
			if got := len(asked(f, since)); got != expected {
				t.Error(got, expected)
			}
		}
		if most != 1 || len(ownerTokens(f.store)) != 13 {
			t.Error(most, len(ownerTokens(f.store)))
		}
	})
}

func TestAnOwnerTokenWithNoAnswerDoesNotHoldUpTheOthers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := recheckFixture(t, "owner-stuck", "owner-gone")
		since := f.fake.Count("user")
		f.fake.On("user", func(r *http.Request, _ string) plextvtest.Reply {
			if r.Header.Get("X-Plex-Token") == "owner-stuck" {
				return plextvtest.Reply{Status: 500}
			}
			return plextvtest.Reply{Status: 401}
		})
		f.ReverifyOwnerTokens()
		if got := asked(f, since); !slices.Equal(got, []string{"owner-stuck"}) {
			t.Fatal(got)
		}
		f.ReverifyOwnerTokens()
		if got := ownerTokens(f.store); !slices.Equal(got, []string{"owner-stuck"}) {
			t.Error(got)
		}
	})
}

func TestOwnerTokensAreCapped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := recheckFixture(t)
		for i := range 101 {
			f.AdmitOwner(context.Background(), fmt.Sprintf("owner-%d", i))
		}
		if got := ownerTokens(f.store); len(got) != 100 || got[0] != "owner-1" {
			t.Error(len(got))
		}
	})
}

func TestStartClaimsWithPlexClaimOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t, func(o *plextv.Options) { o.Config.PlexClaim = "claim-env" })
		f.Start()
		time.Sleep(time.Minute)
		synctest.Wait()
		if f.store.State().Account.Token != "token-for-claim-env" || f.fake.Count("accessList") != 1 ||
			f.fake.Count("certUpload") != 1 {
			t.Error(f.fake.Count("accessList"), f.fake.Count("certUpload"))
		}
		publications := f.fake.Count("publish")
		time.Sleep(30 * time.Minute)
		synctest.Wait()
		if f.fake.Count("publish") != publications+1 || f.fake.Count("accessList") != 2 || f.fake.Count("certUpload") != 1 {
			t.Error("timer:", f.fake.Count("publish"), f.fake.Count("accessList"), f.fake.Count("certUpload"))
		}
	})
}

func TestAnUnclaimedServerAsksPlexTVNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.Start()
		time.Sleep(2 * time.Hour)
		f.SyncSharedTokens(context.Background())
		f.ReverifyOwnerTokens()
		if f.EnsureCertificate(true) {
			t.Error("certificate")
		}
		for _, route := range []string{"publish", "register", "accessList", "certSubject", "user", "exchange"} {
			if f.fake.Count(route) != 0 {
				t.Error("asked", route)
			}
		}
	})
}

func TestCertificateRenewalAndBackOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.fake.On("certSubject", answer(plextvtest.Reply{Status: 429, Body: `{"authToken":"secret-in-body"}`}))
		f.claim(t, "claim-first")
		synctest.Wait()
		failed := f.store.State().Certificate
		if !strings.Contains(failed.LastCSRError, "HTTP 429") || strings.Contains(failed.LastCSRError, "secret-in-body") ||
			strings.Contains(f.log.String(), "secret-in-body") {
			t.Error(failed.LastCSRError)
		}

		f.fake.On("certSubject", nil)
		if f.EnsureCertificate(false) || f.fake.Count("certSubject") != 1 {
			t.Error("no back-off")
		}
		time.Sleep(24 * time.Hour)
		// Requests made at once share one.
		var all sync.WaitGroup
		for range 3 {
			all.Go(func() {
				if !f.EnsureCertificate(false) {
					t.Error("not issued")
				}
			})
		}
		all.Wait()
		if f.fake.Count("certUpload") != 1 || f.store.State().Certificate.LastCSRError != "" {
			t.Error(f.fake.Count("certUpload"))
		}

		// Valid for 90 days: left alone until 30 remain.
		time.Sleep(59 * 24 * time.Hour)
		if !f.EnsureCertificate(false) || f.fake.Count("certUpload") != 1 {
			t.Error("renewed early")
		}
		time.Sleep(2 * 24 * time.Hour)
		if !f.EnsureCertificate(false) || f.fake.Count("certUpload") != 2 {
			t.Error("not renewed")
		}
	})
}

func TestACertificateWhichIsNotOursOrNeverReadyIsRefused(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		other, _, err := plextv.NewCSRForTest("ffff")
		if err != nil {
			t.Fatal(err)
		}
		chain, err := plextvtest.Sign(other, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		f.fake.On("certDownload", answer(plextvtest.Reply{Body: chain}))
		f.claim(t, "claim-first")
		time.Sleep(time.Minute)
		synctest.Wait()
		if c := f.store.State().Certificate; c.CertPEM != "" || !strings.Contains(c.LastCSRError, "cannot be used") {
			t.Error(c.LastCSRError)
		}

		f.fake.On("certDownload", answer(plextvtest.Reply{Status: 202}))
		if f.EnsureCertificate(true) {
			t.Error("issued")
		}
		if c := f.store.State().Certificate; !strings.Contains(c.LastCSRError, "not ready within 1m30s") {
			t.Error(c.LastCSRError)
		}
	})
}

func TestThePublishErrorShownHoldsNoToken(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.fake.On("publish", answer(plextvtest.Reply{Err: errors.New("bad Location https://plex.tv/?X-Plex-Token=hunter2")}))
		f.claim(t, "claim-a")
		shown := f.Status().LastPublishError
		if !strings.Contains(shown, "bad Location") || strings.Contains(shown, "hunter2") {
			t.Error(shown)
		}
	})
}
