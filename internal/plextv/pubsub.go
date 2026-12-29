package plextv

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/logx"
)

// The presence connection is an event stream from one of plex.tv's pubsub servers. While it is open, the
// official apps (the PS5's among them) see the server as online.
const (
	// The *.plex.bz hosts present a certificate for *.plex.tv, so it is verified against this name.
	pubsubTLSName     = "pubsub.plex.tv"
	pubsubIdleTimeout = 5 * time.Minute
	pubsubMinBackoff  = 5 * time.Second
	pubsubMaxBackoff  = 5 * time.Minute
	pubsubFirstDelay  = 100 * time.Millisecond
	// Without an owner there is nothing to connect as.
	pubsubNoOwnerRetry = 15 * time.Second
	pubsubMaxLine      = 64 << 10
	pubsubMaxMessage   = 200 // of the last message, as shown in the admin page
)

// Presence is the state of the presence connection.
type Presence struct {
	Connected   bool      `json:"connected"`
	Host        string    `json:"host,omitempty"`
	Since       time.Time `json:"since,omitzero"`
	LastError   string    `json:"lastError,omitempty"`
	LastMessage string    `json:"lastMessage,omitempty"`
}

var pubsubCommand = regexp.MustCompile(`(?i)command="([^"]+)"`)

// newPubsubClient returns the client of the streams; transport, if not nil, replaces the network.
func newPubsubClient(transport http.RoundTripper) *http.Client {
	if transport == nil {
		// HTTP/1.1, and a new connection each time.
		transport = &http.Transport{TLSClientConfig: &tls.Config{ServerName: pubsubTLSName}, DisableKeepAlives: true}
	}
	// A redirect is a failure: the token is not to follow it.
	return &http.Client{Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// startPresence connects for the claim period e, once. An unclaim or Close ends it.
func (r *Registrar) startPresence(e *claimPeriod) {
	r.mu.Lock()
	start := r.period == e && !e.present
	if start {
		e.present = true
	}
	r.mu.Unlock()
	if start {
		r.background(func() { r.keepPresent(e) })
	}
}

// setPresence changes the status, unless there has been an unclaim since the period e.
func (r *Registrar) setPresence(e *claimPeriod, change func(*Presence)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.period == e && e.ctx.Err() == nil {
		change(&r.presence)
	}
}

func (r *Registrar) keepPresent(e *claimPeriod) {
	var hosts []string
	next := 0 // the host to use
	backoff := pubsubMinBackoff
	for delay := pubsubFirstDelay; ; {
		select {
		case <-e.ctx.Done():
			return
		case <-time.After(delay):
		}
		_, state := r.current()
		if e.ctx.Err() != nil {
			return
		}
		if state.Account.OwnerID == 0 {
			delay = pubsubNoOwnerRetry
			continue
		}

		var err error
		if len(hosts) == 0 {
			if hosts, err = r.server.pubsubServers(e.ctx, state.Account.Token); err != nil {
				r.log.Warn("Failed to list pubsub servers", "err", err)
				r.setPresence(e, func(p *Presence) { *p = Presence{LastError: logx.RedactText(err.Error())} })
			}
		}
		if len(hosts) > 0 {
			host := hosts[next%len(hosts)]
			target := pubsubURL(host) + "/sub/eventsource/" + strconv.FormatInt(state.Account.OwnerID, 10) + "/" +
				url.PathEscape(state.MachineIdentifier) + "?" + url.Values{"X-Plex-Token": {state.Account.Token}}.Encode()
			var connected bool
			connected, err = r.listen(e, host, target, state.MachineIdentifier)
			if e.ctx.Err() != nil {
				return
			}
			if connected {
				backoff = pubsubMinBackoff
			}
			if err != nil {
				next = (next + 1) % len(hosts)
				r.log.Warn("PubSub connection failed", "host", host, "err", err)
				r.setPresence(e, func(p *Presence) {
					p.Connected, p.Host, p.LastError = false, host, logx.RedactText(err.Error())
				})
			} else {
				r.log.Info("PubSub stream ended, reconnecting")
				r.setPresence(e, func(p *Presence) { p.Connected = false })
			}
		}
		delay, backoff = backoff, min(backoff*2, pubsubMaxBackoff)
	}
}

var errPubsubIdle = errors.New("the PubSub stream was idle for too long")

// listen reads one stream until it ends. It reports whether it was connected, and why it failed; a stream
// which the server ended has not.
func (r *Registrar) listen(e *claimPeriod, host, target, machineID string) (bool, error) {
	ctx, cancel := context.WithCancelCause(e.ctx)
	defer cancel(nil)
	// Also bounds the wait for a connection and its headers.
	idle := time.AfterFunc(pubsubIdleTimeout, func() { cancel(errPubsubIdle) })
	defer idle.Stop()

	// The error of net/http quotes the URL, which holds the token.
	failed := func(err error) error {
		if context.Cause(ctx) == errPubsubIdle {
			return errPubsubIdle
		}
		if wrapped, ok := errors.AsType[*url.Error](err); ok {
			return wrapped.Err
		}
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return false, errors.New("plex.tv named an unusable pubsub server")
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("X-Plex-Client-Identifier", machineID)
	req.Header.Set("X-Plex-Product", "Plex Media Server")
	r.log.Info("Connecting to the Plex PubSub presence stream", "host", host)
	res, err := r.pubsub.Do(req)
	if err != nil {
		return false, failed(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false, fmt.Errorf("PubSub HTTP %d from %s", res.StatusCode, host)
	}

	r.setPresence(e, func(p *Presence) {
		*p = Presence{Connected: true, Host: host, Since: time.Now(), LastMessage: p.LastMessage}
	})
	r.log.Info("Plex PubSub presence connected", "host", host)
	lines := bufio.NewScanner(res.Body)
	lines.Buffer(nil, pubsubMaxLine)
	for lines.Scan() {
		idle.Reset(pubsubIdleTimeout)
		if payload, ok := strings.CutPrefix(strings.TrimSpace(lines.Text()), "data:"); ok {
			r.message(e, strings.TrimSpace(payload))
		}
	}
	if err := lines.Err(); err != nil {
		return true, failed(err)
	}
	return true, nil
}

// message acts on what a stream says.
func (r *Registrar) message(e *claimPeriod, payload string) {
	shown := logx.RedactText(payload)
	shown = strings.ToValidUTF8(shown[:min(len(shown), pubsubMaxMessage)], "")
	r.setPresence(e, func(p *Presence) { p.LastMessage = shown })
	m := pubsubCommand.FindStringSubmatch(payload)
	if m == nil {
		return
	}
	r.log.Debug("PubSub command received", "command", m[1])
	switch m[1] {
	case "refreshCertificate":
		r.background(func() { r.EnsureCertificate(true) })
	case "notifySharingChange", "notifyHomeChange":
		r.background(func() { r.SyncSharedTokens(e.ctx) })
	}
}
