package plexapi

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

type onlyToken string

func (t onlyToken) Authenticate(_ context.Context, token, _ string) bool { return token == string(t) }

func (t onlyToken) Watch(token string) func() bool {
	return func() bool { return token == string(t) }
}

type buffer struct{ strings.Builder }

func newAPI(t *testing.T, o Options) *API {
	t.Helper()
	st, err := store.Open(t.TempDir(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	o.Store = st
	o.Config = config.Config{PlexServerName: `Den & "Attic"`, PlexPort: 32400, AdvertisePort: 1234,
		AdvertiseIP: "192.168.1.9"}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if o.Auth == nil {
		o.Auth = onlyToken("good")
	}
	return New(o)
}

func do(a *API, method, target string, header ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://localhost/", nil)
	r.RequestURI = target
	for i := 0; i+1 < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	return w
}

func authed(a *API, method, target string, header ...string) *httptest.ResponseRecorder {
	return do(a, method, target, append(header, "X-Plex-Token", "good")...)
}

func TestSerialisation(t *testing.T) {
	type media struct {
		ID               int  `xml:"id,attr" json:"id"`
		HasVoiceActivity Flag `xml:"hasVoiceActivity,attr" json:"hasVoiceActivity"`
	}
	type item struct {
		XMLName xml.Name `json:"-"`
		Type    string   `xml:"type,attr" json:"type"`
		Title   string   `xml:"title,attr" json:"title"`
		Media   []media  `xml:"Media" json:"Media,omitzero"`
	}
	entry := func(kind, title string, m ...media) item {
		return item{xml.Name{Local: ElementName(kind)}, kind, title, m}
	}
	container := struct {
		AllowSync Flag   `xml:"allowSync,attr" json:"allowSync"`
		Claimed   Flag   `xml:"claimed,attr" json:"claimed"`
		Metadata  []item `xml:"Metadata" json:"Metadata,omitzero"`
	}{false, true, []item{entry("movie", `Test & "Movie" <3`, media{ID: 1}), entry("show", "Test Show")}}

	out, err := marshal("MediaContainer", container, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`<?xml version="1.0" encoding="UTF-8"?>` + "\n<MediaContainer ", `allowSync="0"`,
		`claimed="1"`, `<Video type="movie" title="Test &amp; &#34;Movie&#34; &lt;3"><Media id="1" hasVoiceActivity="0">`,
		`<Directory type="show"`} {
		if !strings.Contains(string(out), want) {
			t.Errorf("XML lacks %q: %s", want, out)
		}
	}
	out, err = marshal("MediaContainer", container, true)
	want := `{"MediaContainer":{"allowSync":false,"claimed":true,"Metadata":[{"type":"movie","title":"Test & \"Movie\" <3",` +
		`"Media":[{"id":1,"hasVoiceActivity":false}]},{"type":"show","title":"Test Show"}]}}` + "\n"
	if err != nil || string(out) != want {
		t.Errorf("JSON: %s %v", out, err)
	}
	for kind, tag := range map[string]string{"episode": "Video", "track": "Track", "photo": "Photo", "": "Directory"} {
		if ElementName(kind) != tag {
			t.Error(kind)
		}
	}
}

func TestFormatIsChosenByAcceptOrQuery(t *testing.T) {
	a := newAPI(t, Options{})
	for _, c := range []struct {
		target, accept string
		asJSON         bool
	}{
		{"/identity", "", false},
		{"/identity", "text/xml", false},
		{"/identity", "Application/JSON, text/plain", true},
		{"/identity?X-Plex-Format=json", "", true},
	} {
		w := do(a, "GET", c.target, "Accept", c.accept)
		want, contentType := "<?xml", "text/xml; charset=utf-8"
		if c.asJSON {
			want, contentType = `{"MediaContainer":{"size":0,"apiVersion":"1.2.3","claimed":false,`, "application/json; charset=utf-8"
		}
		if w.Code != 200 || !strings.HasPrefix(w.Body.String(), want) || w.Header().Get("Content-Type") != contentType ||
			w.Header().Get("Cache-Control") != "no-cache" ||
			w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) {
			t.Error(c, w.Code, w.Header(), w.Body)
		}
	}
}

func TestCORS(t *testing.T) {
	a := newAPI(t, Options{})
	h := do(a, "OPTIONS", "/library/sections", "Origin", "https://app.plex.tv",
		"Access-Control-Request-Headers", "X-Plex-Token, X-Plex-Client-Capabilities").Header()
	for name, want := range map[string]string{
		"Access-Control-Allow-Origin":          "https://app.plex.tv",
		"Vary":                                 "Origin",
		"Access-Control-Allow-Private-Network": "true",
		"Access-Control-Allow-Headers":         "X-Plex-Token, X-Plex-Client-Capabilities",
		"Content-Length":                       "0",
		"X-Plex-Protocol":                      "1.0",
	} {
		if h.Get(name) != want {
			t.Errorf("%s: %q", name, h.Get(name))
		}
	}
	w := do(a, "GET", "/identity")
	if w.Header().Get("Access-Control-Allow-Origin") != "*" || w.Header().Get("Vary") != "" ||
		!strings.Contains(w.Header().Get("Access-Control-Allow-Headers"), "X-Plex-Token") {
		t.Error(w.Header())
	}
}

var protected = []string{"/", "/media/providers", "/servers", "/myplex/account", "/:/prefs", "/clients/profiles",
	"/accounts", "/accounts/1", "/devices", "/devices/x", "/activities", "/butler", "/updater/status", "/clients",
	"/status/sessions/history/all", "/sync", "/:/rate", "/actions/removeFromContinueWatching",
	"/myplex/refreshReachability", "/library/metadata/1/userState", "/diagnostics", "/system/x", "/service/x"}

func TestEveryRouteButIdentityNeedsAToken(t *testing.T) {
	a := newAPI(t, Options{})
	for _, target := range append([]string{"/nothing", "/identity/x", "/:/websockets/notifications"}, protected...) {
		for _, header := range [][]string{nil, {"X-Plex-Token", "bad"}} {
			w := do(a, "GET", target, header...)
			if w.Code != 401 || !strings.Contains(w.Body.String(), "401 Unauthorized") {
				t.Error(target, header, w.Code)
			}
		}
	}
	// Nil refuses even what looks like a good token.
	refusing := newAPI(t, Options{Auth: RefuseAll{}})
	for _, a := range []*API{refusing, New(Options{Store: refusing.Store, Log: refusing.Log})} {
		if w := authed(a, "GET", "/"); w.Code != 401 {
			t.Error(w.Code)
		}
		if w := do(a, "GET", "/identity"); w.Code != 200 {
			t.Error(w.Code)
		}
	}
	for _, target := range protected {
		if w := authed(a, "GET", target); w.Code != 200 {
			t.Error(target, w.Code, w.Body)
		}
		if w := do(a, "GET", target+"?x-plex-token=good"); w.Code != 200 {
			t.Error("in the query:", target, w.Code)
		}
	}
}

func TestPublicForSomeMethodsOnly(t *testing.T) {
	a := newAPI(t, Options{})
	a.HandlePublic(`/asset/([^/]+)`, func(w http.ResponseWriter, r *Request) error {
		io.WriteString(w, r.Match[1])
		return nil
	}, "GET", "HEAD")
	if w := do(a, "GET", "/asset/abc"); w.Code != 200 || w.Body.String() != "abc" {
		t.Error(w.Code, w.Body)
	}
	if w := do(a, "POST", "/asset/abc"); w.Code != 401 {
		t.Error(w.Code)
	}
	// Dot segments are resolved before the route is chosen, so they cannot borrow a public one.
	for _, target := range []string{"/asset/x/../../servers", "/asset/%2e%2e/servers"} {
		if w := do(a, "GET", target); w.Code != 401 {
			t.Error(target, w.Code)
		}
	}
}

func TestPathsAreNormalisedWithoutRedirects(t *testing.T) {
	a := newAPI(t, Options{})
	for _, target := range []string{"//identity", "/identity/", "/identity//", "/x/../identity",
		"http://elsewhere.invalid/identity"} {
		if w := do(a, "GET", target); w.Code != 200 {
			t.Error(target, w.Code)
		}
	}
	if w := authed(a, "GET", "//"); w.Code != 200 || !strings.Contains(w.Body.String(), "<Directory ") {
		t.Error(w.Code, w.Body)
	}
	if w := authed(a, "GET", "/nothing"); w.Code != 404 || w.Body.String() != "Not Found" {
		t.Error(w.Code, w.Body)
	}
}

func TestServerRoutes(t *testing.T) {
	a := newAPI(t, Options{
		Sections: func(context.Context) ([]store.Section, error) {
			return []store.Section{{SectionSpec: store.SectionSpec{Type: store.Show, Title: "Shows"}, ID: 2, UUID: "u"}}, nil
		},
		Transcodes: func() int { return 3 },
	})
	a.Store.Update(func(s *store.State) {
		s.Account = store.Account{Token: "server-secret", OwnerUsername: "sam"}
		s.Certificate.Hash = "abc"
	})
	id := a.Store.State().MachineIdentifier
	for target, wants := range map[string][]string{
		"/": {`size="23"`, `friendlyName="Den &amp; &#34;Attic&#34;"`, `certificate="1"`, `myPlex="1"`,
			`myPlexUsername="sam"`, `ownerFeatures=""`, `transcoderActiveVideoSessions="3"`, `hubSearch="1"`,
			`<Directory count="1" key="actions" title="actions">`, `machineIdentifier="` + id + `"`},
		"/media/providers": {`<MediaContainer size="1" `, `<MediaProvider identifier="com.plexapp.plugins.library"`,
			`<Directory hubKey="/hubs" title="Home"></Directory>`,
			`agent="tv.plex.agents.series" language="en-US" refreshing="0" scanner="Plex TV Series" uuid="u" id="2"`,
			`key="/library/sections/2/all?type=2"`, `<Action id="removeFromContinueWatching"`,
			`<Feature key="/:/timeline" scrobbleKey="/:/scrobble" type="timeline" unscrobbleKey="/:/unscrobble">`},
		"/servers":          {`host="localhost"`, `port="1234"`},
		"/myplex/account":   {`<MyPlex authToken="redacted" username="sam"`, `privateAddress="192.168.1.9"`, `publicPort="1234"`},
		"/:/prefs":          {`<MediaContainer size="16">`, `default="1" value="1" hidden="0"`, `default="0" value="1"`, `value="1234"`},
		"/clients/profiles": {`<MediaContainer size="23">`, `<Profile key="tvOS" title="tvOS">`},
		"/accounts":         {`identifier="com.plexapp.system.accounts"`, `name="sam"`},
		"/devices":          {`clientIdentifier="` + id + `"`},
		"/sync":             {`<MediaContainer size="0" content="plugins">`},
		"/activities":       {`<MediaContainer size="0">`},
	} {
		w := authed(a, "GET", target)
		for _, want := range wants {
			if !strings.Contains(w.Body.String(), want) {
				t.Errorf("%s lacks %q: %s", target, want, w.Body)
			}
		}
		if strings.Contains(w.Body.String(), "server-secret") {
			t.Error("the server's token was sent by", target)
		}
		j := authed(a, "GET", target, "Accept", "application/json")
		if !json.Valid(j.Body.Bytes()) {
			t.Error(target, j.Body)
		}
	}
	if w := authed(a, "PUT", "/:/prefs"); w.Code != 200 || w.Body.Len() != 0 {
		t.Error(w.Code, w.Body)
	}
	body := authed(a, "GET", "/media/providers", "Accept", "application/json").Body.String()
	for _, want := range []string{`"Directory":[{"hubKey":"/hubs","title":"Home"},{`, `"refreshing":false`} {
		if !strings.Contains(body, want) {
			t.Errorf("lacks %s: %s", want, body)
		}
	}
	if w := authed(a, "POST", "/myplex/claim"); w.Code != 404 {
		t.Error("claim is gone:", w.Code)
	}
}

func TestFailuresAreAnsweredAndLoggedWithoutTheQuery(t *testing.T) {
	var logged buffer
	a := newAPI(t, Options{Log: logx.New(&logged, slog.LevelInfo)})
	a.Handle(`/error`, func(http.ResponseWriter, *Request) error { return errors.New("boom") })
	a.Handle(`/panic`, func(http.ResponseWriter, *Request) error { panic("crash") })
	a.Handle(`/bad`, func(w http.ResponseWriter, r *Request) error {
		_, err := server.Decode("%zz")
		return err
	})
	a.Handle(`/late`, func(w http.ResponseWriter, r *Request) error {
		io.WriteString(w, "start")
		return errors.New("too late")
	})
	for target, status := range map[string]int{"/error": 500, "/panic": 500, "/bad": 400} {
		if w := authed(a, "GET", target+"?secret=hidden-value"); w.Code != status {
			t.Error(target, w.Code)
		}
	}
	func() {
		defer func() {
			if recover() != http.ErrAbortHandler {
				t.Error("a begun response was not cut off")
			}
		}()
		authed(a, "GET", "/late")
	}()
	do(a, "GET", "/?X-Plex-Token=hidden-value")
	text := logged.String()
	if strings.Contains(text, "hidden-value") || !strings.Contains(text, "boom") || !strings.Contains(text, "crash") {
		t.Error(text)
	}
}

// exchange sends bytes exactly as given and returns everything received until the server closes.
func exchange(t *testing.T, address, payload string, secure bool) string {
	t.Helper()
	var conn net.Conn
	var err error
	if secure {
		conn, err = tls.Dial("tcp", address, &tls.Config{InsecureSkipVerify: true})
	} else {
		conn, err = net.Dial("tcp", address)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	io.WriteString(conn, payload)
	out, err := io.ReadAll(conn)
	if err != nil && len(out) == 0 {
		t.Fatalf("%q: %v", payload, err)
	}
	return string(out)
}

func raw(target, host, method, header string) string {
	return method + " " + target + " HTTP/1.1\r\nHost: " + host + "\r\n" + header + "Connection: close\r\n\r\n"
}

func TestMalformedRequestsGet400AndServingContinues(t *testing.T) {
	var logged buffer
	log := logx.New(&logged, slog.LevelError)
	a := newAPI(t, Options{Log: log})
	s, err := server.New(server.Options{Handler: a, Log: log, FallbackName: "localhost"})
	if err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go s.Serve(l)
	defer s.Close()

	id := func(host string) string { return raw("/identity", host, "GET", "") }
	auth := "X-Plex-Token: good\r\n"
	malformed := []string{
		id("bad host"), id("["), id("localhost:port"), id("user@localhost"), id("localhost/path"), id(""),
		raw("/%", "localhost", "GET", ""), raw("/%zz", "localhost", "GET", ""),
		raw("/identity?x=%E0%A4", "localhost", "GET", ""), raw("http://[", "localhost", "GET", ""),
		raw("identity", "localhost", "GET", ""), raw("*", "localhost", "GET", ""),
		raw("/", "bad host", "OPTIONS", ""), raw("/library/sections/1/genre/%zz", "localhost", "GET", auth),
		// Refused by net/http rather than by us.
		"GET /a b HTTP/1.1\r\nHost: localhost\r\n\r\n", "nonsense\r\n\r\n",
		"GET / HTTP/1.1\r\n\r\n",
	}
	status := func(response string) string {
		_, rest, _ := strings.Cut(response, " ")
		code, _, _ := strings.Cut(rest, " ")
		return code
	}
	for _, secure := range []bool{false, true} {
		for _, request := range malformed {
			if got := status(exchange(t, l.Addr().String(), request, secure)); got != "400" {
				t.Errorf("secure %v, %q: %s", secure, request, got)
			}
		}
		for _, target := range []string{"/identity", "//identity", "http://elsewhere.invalid/identity"} {
			if got := status(exchange(t, l.Addr().String(), raw(target, "localhost", "GET", ""), secure)); got != "200" {
				t.Error(secure, target, got)
			}
		}
		star := exchange(t, l.Addr().String(), raw("*", "localhost", "OPTIONS", ""), secure)
		if status(star) != "200" || !strings.Contains(star, "Access-Control-Allow-Methods") {
			t.Error(secure, star)
		}
		head := exchange(t, l.Addr().String(), raw("/identity", "localhost", "HEAD", ""), secure)
		if status(head) != "200" || !strings.HasSuffix(head, "\r\n\r\n") || strings.Contains(head, "Content-Length: 0") {
			t.Error(secure, head)
		}
	}
	if logged.Len() > 0 {
		t.Error(logged.String())
	}
}
