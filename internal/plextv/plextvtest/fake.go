// Package plextvtest is plex.tv for the tests, as an http.RoundTripper: nothing goes near the network.
package plextvtest

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// OwnerID is the account of the tokens which Fake says are the owner's.
const OwnerID = 7

// CertHash is in the name of the certificates which Fake issues.
const CertHash = "0123456789abcdef"

// Reply is an answer of the fake.
type Reply struct {
	Status int // 0 is 200
	Body   string
	Err    error // fails the request instead
	// Stream, if set, is the body instead. It is closed when the request is given up.
	Stream *io.PipeReader
}

// Handler answers a request of one route. It may block: it is not stopped when the request is given up,
// so that late answers can be tested.
type Handler func(r *http.Request, body string) Reply

// Fake answers as plex.tv does. Tokens starting "owner" or "token-for-" are the owner's, any other is
// unknown; a claim token c gives the server token "token-for-c"; the access list is "shared-token".
type Fake struct {
	mu       sync.Mutex
	handlers map[string]Handler
	calls    map[string][]*Request
	issued   string // the certificate chain last signed
}

// Request is one which was made.
type Request struct {
	*http.Request
	Body string
}

// New returns a fake with the default answers.
func New() *Fake {
	return &Fake{handlers: map[string]Handler{}, calls: map[string][]*Request{}}
}

// On replaces the answers of a route; nil restores the default. The routes are createPIN, checkPIN,
// claimToken, exchange, user, publish, register, accessList, certSubject, certUpload, certDownload,
// pubsubServers and pubsub, which by default stays open and says nothing.
func (f *Fake) On(route string, h Handler) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.handlers[route] = h
}

// Requests returns those made of a route.
func (f *Fake) Requests(route string) []*Request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]*Request(nil), f.calls[route]...)
}

// Count is the number of requests made of a route.
func (f *Fake) Count(route string) int { return len(f.Requests(route)) }

// AccessList is the document listing the tokens.
func AccessList(tokens ...string) string {
	var out strings.Builder
	out.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n<access_tokens>")
	for _, token := range tokens {
		out.WriteString(`<access_token token="` + token + `"/>`)
	}
	out.WriteString("</access_tokens>\n")
	return out.String()
}

var routes = []struct {
	name, method string
	path         *regexp.Regexp
}{
	{"createPIN", "POST", regexp.MustCompile(`^/api/v2/pins$`)},
	{"checkPIN", "GET", regexp.MustCompile(`^/api/v2/pins/\d+$`)},
	{"claimToken", "GET", regexp.MustCompile(`^/api/claim/token\.json$`)},
	{"exchange", "POST", regexp.MustCompile(`^/api/claim/exchange$`)},
	{"user", "GET", regexp.MustCompile(`^/api/v2/user$`)},
	{"publish", "PUT", regexp.MustCompile(`^/devices/[^/]+$`)},
	{"register", "POST", regexp.MustCompile(`^/servers\.xml$`)},
	{"accessList", "GET", regexp.MustCompile(`^/api/servers/[^/]+/access_tokens\.xml$`)},
	{"certSubject", "GET", regexp.MustCompile(`/certificate/subject$`)},
	{"certUpload", "PUT", regexp.MustCompile(`/certificate/csr$`)},
	{"certDownload", "GET", regexp.MustCompile(`/certificate/download$`)},
	{"pubsubServers", "GET", regexp.MustCompile(`^/services/pubsub/servers$`)},
	{"pubsub", "GET", regexp.MustCompile(`^/sub/eventsource/[^/]+/[^/]+$`)},
}

// RoundTrip implements http.RoundTripper.
func (f *Fake) RoundTrip(r *http.Request) (*http.Response, error) {
	var body []byte
	if r.Body != nil {
		body, _ = io.ReadAll(r.Body)
		r.Body.Close()
	}
	name := ""
	for _, route := range routes {
		if route.method == r.Method && route.path.MatchString(r.URL.Path) {
			name = route.name
		}
	}
	f.mu.Lock()
	f.calls[name] = append(f.calls[name], &Request{r, string(body)})
	handle := f.handlers[name]
	f.mu.Unlock()
	if handle == nil {
		handle = func(r *http.Request, body string) Reply { return f.answer(name, r, body) }
	}
	reply := handle(r, string(body))
	if reply.Err != nil {
		return nil, reply.Err
	}
	if reply.Status == 0 {
		reply.Status = http.StatusOK
	}
	res := &http.Response{StatusCode: reply.Status, Header: http.Header{}, Request: r,
		Body: io.NopCloser(strings.NewReader(reply.Body))}
	if stream := reply.Stream; stream != nil {
		context.AfterFunc(r.Context(), func() { stream.CloseWithError(context.Cause(r.Context())) })
		res.Body = stream
	}
	return res, nil
}

func (f *Fake) answer(route string, r *http.Request, body string) Reply {
	token := r.Header.Get("X-Plex-Token")
	switch route {
	case "createPIN":
		return Reply{Status: 201, Body: `{"id":1,"code":"pin-code","authToken":null}`}
	case "checkPIN":
		return Reply{Body: `{"id":1,"code":"pin-code","authToken":"owner-signing-in"}`}
	case "claimToken":
		return Reply{Body: `{"token":"claim-from-pin"}`}
	case "exchange":
		return Reply{Body: "<user><authentication-token>token-for-" + r.URL.Query().Get("token") + "</authentication-token></user>"}
	case "user":
		if strings.HasPrefix(token, "owner") || strings.HasPrefix(token, "token-for-") {
			return Reply{Body: `{"id":7,"username":"owner","email":"owner@example.invalid"}`}
		}
		return Reply{Status: 401}
	case "publish", "register":
		return Reply{}
	case "accessList":
		return Reply{Body: AccessList("shared-token")}
	case "certSubject":
		return Reply{Body: `<certificate commonName="*.` + CertHash + `.plex.direct"/>`}
	case "certUpload":
		chain, err := Sign(body, 90*24*time.Hour)
		if err != nil {
			return Reply{Status: 400, Body: err.Error()}
		}
		f.mu.Lock()
		f.issued = chain
		f.mu.Unlock()
		return Reply{Status: 201}
	case "certDownload":
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.issued == "" {
			return Reply{Status: 202}
		}
		return Reply{Body: f.issued}
	case "pubsubServers":
		return Reply{Body: `<MediaContainer size="1"><Server host="pubsub.invalid"/></MediaContainer>`}
	case "pubsub":
		stream, _ := io.Pipe()
		return Reply{Stream: stream}
	}
	return Reply{Status: 404}
}

var requestBlock = regexp.MustCompile(`(?s)-----BEGIN NEW CERTIFICATE REQUEST-----.*?-----END NEW CERTIFICATE REQUEST-----\n`)

var authority = sync.OnceValues(func() (*rsa.PrivateKey, error) { return rsa.GenerateKey(rand.Reader, 2048) })

// Sign issues a certificate for the signing request found in text.
func Sign(text string, lifetime time.Duration) (string, error) {
	block, _ := pem.Decode([]byte(requestBlock.FindString(text)))
	if block == nil {
		return "", errors.New("no certificate request")
	}
	request, err := x509.ParseCertificateRequest(block.Bytes)
	if err == nil {
		err = request.CheckSignature()
	}
	if err != nil {
		return "", err
	}
	key, err := authority()
	if err != nil {
		return "", err
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(now.UnixNano()), Subject: request.Subject, DNSNames: []string{request.Subject.CommonName},
		NotBefore: now.Add(-time.Minute), NotAfter: now.Add(lifetime),
	}
	issuer := &x509.Certificate{Subject: pkix.Name{CommonName: "Fake plex.tv test CA"}}
	der, err := x509.CreateCertificate(rand.Reader, template, issuer, request.PublicKey, key)
	if err != nil {
		return "", err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), nil
}
