package plextv_test

import (
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/plextv/plextvtest"
)

// streams makes the fake hand each pubsub connection's writer to the test.
func streams(f *fixture) chan *io.PipeWriter {
	opened := make(chan *io.PipeWriter, 100)
	f.fake.On("pubsub", func(*http.Request, string) plextvtest.Reply {
		r, w := io.Pipe()
		opened <- w
		return plextvtest.Reply{Stream: r}
	})
	return opened
}

func TestPresenceConnectsAndActsOnCommands(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		opened := streams(f)
		if err := f.Claim(t.Context(), "claim-abc"); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		stream := <-opened
		r := f.fake.Requests("pubsub")[0]
		if r.URL.Host != "pubsub.invalid:443" || r.URL.Scheme != "https" ||
			r.URL.Path != "/sub/eventsource/7/"+f.store.State().MachineIdentifier ||
			r.URL.Query().Get("X-Plex-Token") != "token-for-claim-abc" {
			t.Fatal(r.URL)
		}
		if p := f.Status().Presence; !p.Connected || p.Host != "pubsub.invalid" || p.Since.IsZero() {
			t.Fatalf("%+v", p)
		}

		f.fake.On("accessList", func(*http.Request, string) plextvtest.Reply {
			return plextvtest.Reply{Body: plextvtest.AccessList("new-token")}
		})
		for _, command := range []string{"notifySharingChange", "notifyHomeChange"} {
			lists := f.fake.Count("accessList")
			io.WriteString(stream, ": keepalive\r\ndata: <Message command=\""+command+"\"/>\r\n\r\n")
			synctest.Wait()
			if f.fake.Count("accessList") != lists+1 || !slices.Equal(f.store.State().SharedTokens, []string{"new-token"}) {
				t.Fatal(command, f.fake.Count("accessList"), f.store.State().SharedTokens)
			}
		}
		time.Sleep(time.Minute) // the certificate of the claim
		certificates := f.fake.Count("certUpload")
		io.WriteString(stream, `data: <Message command="refreshCertificate"/>`+"\n")
		time.Sleep(time.Minute)
		if f.fake.Count("certUpload") != certificates+1 {
			t.Error("certificate not refreshed")
		}
		io.WriteString(stream, "data: token=hidden "+strings.Repeat("x", 500)+"\n")
		synctest.Wait()
		if m := f.Status().Presence.LastMessage; len(m) != 200 || strings.Contains(m, "hidden") {
			t.Error(m)
		}

		f.Unclaim()
		synctest.Wait()
		if _, err := stream.Write([]byte("x")); err == nil {
			t.Error("the stream is still read")
		}
		if p := f.Status().Presence; p.Connected || p.LastMessage != "" || p.LastError != "" {
			t.Errorf("%+v", p)
		}
		time.Sleep(time.Hour)
		if n := f.fake.Count("pubsub"); n != 1 {
			t.Error("connections after the unclaim", n)
		}

		// A new claim lists the servers afresh.
		if err := f.Claim(t.Context(), "claim-def"); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		if f.fake.Count("pubsubServers") != 2 || !f.Status().Presence.Connected {
			t.Error("not connected again")
		}
	})
}

func TestPresenceDropsAnIdleStream(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		opened := streams(f)
		if err := f.Claim(t.Context(), "claim-abc"); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		stream := <-opened
		time.Sleep(4 * time.Minute)
		io.WriteString(stream, ": ping\n")
		time.Sleep(4 * time.Minute)
		if n := f.fake.Count("pubsub"); n != 1 {
			t.Fatal("dropped while not idle", n)
		}
		time.Sleep(time.Minute + 10*time.Second)
		if f.fake.Count("pubsub") != 2 {
			t.Fatal("not reconnected")
		}
		if !strings.Contains(f.log.String(), "idle for too long") {
			t.Error("no reason logged")
		}
	})
}

func TestPresenceBacksOffAndRotatesHosts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		f.fake.On("pubsubServers", func(*http.Request, string) plextvtest.Reply {
			return plextvtest.Reply{Body: `<MediaContainer><Server host="a.invalid"/><Server host="b.invalid"/></MediaContainer>`}
		})
		var at []time.Duration
		start := time.Now()
		status := http.StatusServiceUnavailable
		f.fake.On("pubsub", func(*http.Request, string) plextvtest.Reply {
			at = append(at, time.Since(start).Round(time.Second))
			if len(at)%2 == 0 {
				return plextvtest.Reply{Err: errors.New("no route")}
			}
			return plextvtest.Reply{Status: status}
		})
		if err := f.Claim(t.Context(), "claim-abc"); err != nil {
			t.Fatal(err)
		}
		time.Sleep(1000 * time.Second)
		synctest.Wait()
		s := time.Second
		want := []time.Duration{0, 5 * s, 15 * s, 35 * s, 75 * s, 155 * s, 315 * s, 615 * s, 915 * s}
		if !slices.Equal(at, want) {
			t.Error(at)
		}
		requests := f.fake.Requests("pubsub")
		if requests[0].URL.Host != "a.invalid:443" || requests[1].URL.Host != "b.invalid:443" ||
			requests[2].URL.Host != "a.invalid:443" {
			t.Error("hosts not rotated")
		}
		if p := f.Status().Presence; p.Connected || p.LastError == "" || strings.Contains(p.LastError, "token-for") {
			t.Errorf("%+v", p)
		}
		if strings.Contains(f.log.String(), "token-for") {
			t.Error("token logged")
		}
		f.Close()
	})
}
