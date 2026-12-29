package plextv

import (
	"context"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// NewCSRForTest is for the tests outside the package.
func NewCSRForTest(hash string) (string, string, error) {
	return newCSR(certificateSubject{hash: hash})
}

func TestParseAccessTokens(t *testing.T) {
	for document, want := range map[string][]string{
		`<access_tokens/>`: nil,
		`<?xml version="1.0"?><MediaContainer size="0"></MediaContainer>`:                                   nil,
		"\uFEFF<?xml version=\"1.0\"?>\n<!-- x -->\n<access_tokens>\n</access_tokens>\n":                    nil,
		`<access_tokens><access_token title="a>b" token="one&amp;two"/><token token="t"/></access_tokens>`:  {"one&two", "t"},
		`<MediaContainer><AccessToken/><access_token token="x"/><access_token token="x"/></MediaContainer>`: {"x"},
	} {
		got, err := parseAccessTokens(document)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("%q: %q %v", document, got, err)
		}
	}
	for _, document := range []string{
		"", "<html><body>Error</body></html>", `<access_tokens><access_token token="x"/>`,
		`<MediaContainer size="1"><access_token token="x"/>`, `<access_tokens><access_token/></access_tokens>`,
		`<access_tokens><error>no</error></access_tokens>`, `<access_tokens/><more/>`, `<access_tokensx/>`,
	} {
		if got, err := parseAccessTokens(document); err == nil {
			t.Errorf("%q read as %q", document, got)
		}
	}
}

func TestAuthToken(t *testing.T) {
	for body, want := range map[string]string{
		"<user><authentication-token> a </authentication-token></user>": "a",
		`{"authToken":"b"}`:               "b",
		`{"user":{"authToken":"c"}}`:      "c",
		`<user authenticationToken="d"/>`: "d",
		`<user authToken="e"/>`:           "e",
		`<errors/>`:                       "",
		`{`:                               "",
	} {
		if got := authToken(body); got != want {
			t.Errorf("%q: %q", body, got)
		}
	}
}

func TestRegistrationDate(t *testing.T) {
	for ms, want := range map[int64]string{1700000000000: "1700000000000000", 1767000000123: "1767000000123007"} {
		if got := registrationDate(time.UnixMilli(ms)); got != want {
			t.Error(ms, got)
		}
	}
}

func TestCertificateChain(t *testing.T) {
	block := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("abc")}))
	der := "\x30" + strings.Repeat("x", 120)
	for body, want := range map[string]string{
		"junk\n" + block + "junk\n" + block:                         block + block,
		`{"cert":"` + strings.ReplaceAll(block, "\n", `\n`) + `"}`:  block,
		`{"chain":"` + strings.ReplaceAll(block, "\n", `\n`) + `"}`: block,
		der:              "-----BEGIN CERTIFICATE-----\n",
		`{"error":"no"}`: "",
		"not ready":      "",
		"":               "",
	} {
		got := certificateChain([]byte(body))
		if body == der && strings.HasPrefix(got, want) {
			continue
		}
		if got != want {
			t.Errorf("%q: %q", body, got)
		}
	}
}

func TestCSR(t *testing.T) {
	// A subject as plex.tv might give it, used as it is.
	raw, _ := base64.StdEncoding.DecodeString("MBQxEjAQBgNVBAMTCWZyb20tcGxleA==")
	csr, key, err := newCSR(certificateSubject{hash: "abc", raw: raw})
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(csr))
	if block.Type != "NEW CERTIFICATE REQUEST" || !strings.Contains(string(block.Bytes), string(raw)) ||
		!strings.Contains(key, "BEGIN PRIVATE KEY") {
		t.Error(csr)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestErrorsDoNotQuoteTheQuery(t *testing.T) {
	c := newClient(identity{provides: "server"}, roundTrip(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("connection refused")
	}))
	_, err := c.exchangeClaim(context.Background(), "claim-secret")
	if err == nil || strings.Contains(err.Error(), "secret") || !strings.Contains(err.Error(), "/api/claim/exchange") {
		t.Error(err)
	}
	err = c.register(context.Background(), "server-secret", registration{})
	if err == nil || strings.Contains(err.Error(), "secret") {
		t.Error(err)
	}
}

func TestRedirectsDoNotTakeTheTokenElsewhere(t *testing.T) {
	var got http.Header
	other := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = r.Header }))
	defer other.Close()
	first := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusFound))
	defer first.Close()
	c := newClient(identity{}, nil)
	c.plexTV = first.URL
	if _, _, err := c.do(context.Background(), call{method: "GET", path: "/", token: "secret"}); err != nil {
		t.Fatal(err)
	}
	if got.Get("X-Plex-Token") != "" || got.Get("Referer") != "" {
		t.Error(got)
	}
}
