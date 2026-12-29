package plextv

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/logx"
)

const (
	pinPollInterval = 2 * time.Second
	pinLifetime     = 5 * time.Minute
)

// PINStatus is how far a sign-in has got.
type PINStatus string

// The states of a sign-in.
const (
	PINWaiting  PINStatus = "waiting"
	PINClaiming PINStatus = "claiming"
	PINClaimed  PINStatus = "claimed"
	PINError    PINStatus = "error"
	PINExpired  PINStatus = "expired"
)

// PIN is a sign-in at plex.tv which claims the server once approved.
type PIN struct {
	ID        int       `json:"id"`
	Code      string    `json:"code"`
	AuthURL   string    `json:"authUrl"`
	CreatedAt time.Time `json:"createdAt"`
	Status    PINStatus `json:"status"`
	Error     string    `json:"error,omitempty"`
}

type pinLogin struct {
	PIN    // guarded by Registrar.mu
	cancel context.CancelFunc
}

// StartPINLogin starts a sign-in, replacing any before it. It is followed in the background.
func (r *Registrar) StartPINLogin(ctx context.Context) (PIN, error) {
	e, _ := r.current()
	check := func() error { return r.claimable(e, r.store.State()) } // the caller holds mu
	r.mu.Lock()
	err := check()
	r.mu.Unlock()
	if err != nil {
		return PIN{}, err
	}
	ctx, done := bind(ctx, e)
	defer done()
	created, err := r.app.createPIN(ctx)
	if err != nil {
		return PIN{}, err
	}

	r.mu.Lock()
	if err := check(); err != nil {
		r.mu.Unlock()
		return PIN{}, err
	}
	if r.pin != nil {
		r.pin.cancel()
	}
	poll, cancel := context.WithCancel(e.ctx)
	login := &pinLogin{PIN{ID: created.ID, Code: created.Code, AuthURL: r.app.signInURL(created),
		CreatedAt: time.Now(), Status: PINWaiting}, cancel}
	r.pin = login
	started := login.PIN
	r.mu.Unlock()

	r.background(func() {
		defer cancel()
		r.followPIN(poll, e, login)
	})
	return started, nil
}

// followPIN waits for the PIN to be approved. ctx ends when it is replaced or the server is unclaimed.
func (r *Registrar) followPIN(ctx context.Context, e *claimPeriod, login *pinLogin) {
	set := func(status PINStatus, message string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		login.Status, login.Error = status, message
	}
	fail := func(err error) {
		if refusal, ok := errors.AsType[*Error](err); ok && refusal.Status == http.StatusNotFound {
			set(PINExpired, "PIN has expired")
			return
		}
		set(PINError, logx.RedactText(err.Error()))
	}
	ticker := time.NewTicker(pinPollInterval)
	defer ticker.Stop()
	deadline := time.Now().Add(pinLifetime)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if time.Now().After(deadline) {
			set(PINExpired, "Authorisation timed out; please start again")
			return
		}
		checked, err := r.app.checkPIN(ctx, login.ID, login.Code)
		// Unclaimed or replaced while waiting on plex.tv.
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			fail(err)
			return
		}
		if checked.AuthToken == "" {
			continue
		}
		set(PINClaiming, "")
		// Not under ctx: once approved, a newer PIN does not stop this claim.
		claimToken, err := r.app.claimToken(e.ctx, checked.AuthToken)
		if err == nil {
			err = r.claim(e.ctx, e, claimToken)
		}
		if err != nil {
			fail(err)
			return
		}
		set(PINClaimed, "")
		return
	}
}
