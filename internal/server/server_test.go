package server

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Far apart, so that a loaded machine does not turn one outcome into the other.
var fast = Options{
	FirstByteTimeout: 400 * time.Millisecond,
	HeadersTimeout:   600 * time.Millisecond,
	RequestTimeout:   600 * time.Millisecond,
	KeepAliveTimeout: 400 * time.Millisecond,
}

const (
	closeLimit = 6 * time.Second
	// Longer than every one of the fast timeouts, alone or added together.
	longer = 2500 * time.Millisecond

	get        = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"
	halfHeader = "GET / HTTP/1.1\r\nHost: loc"
	halfBody   = "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nabc"
)

// The start of a TLS record which announces far more than will ever follow.
var partialHello = string([]byte{0x16, 0x03, 0x01, 0x02, 0x00, 0x01})

func start(t *testing.T, o Options, handler http.HandlerFunc) (*Server, string) {
	t.Helper()
	o.Handler, o.Log, o.FallbackName = handler, slog.New(slog.DiscardHandler), "localhost"
	s, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	served := make(chan error, 1)
	go func() { served <- s.Serve(l) }()
	t.Cleanup(func() {
		s.Close()
		if err := <-served; err != http.ErrServerClosed {
			t.Error("Serve:", err)
		}
	})
	return s, l.Addr().String()
}

func ok(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok") }

// client is a raw connection which collects what it receives.
type client struct {
	net.Conn
	closed chan struct{} // closed when the connection has ended

	mu     sync.Mutex
	head   []byte // the first 100 kB
	total  int
	paused sync.Mutex // held to stop reading
}

func open(t *testing.T, address string, secure bool) *client {
	t.Helper()
	var conn net.Conn
	var err error
	if secure {
		conn, err = tls.Dial("tcp", address, &tls.Config{InsecureSkipVerify: true})
	} else {
		conn, err = net.Dial("tcp", address)
	}
	if err != nil {
		t.Error(err)
		conn, _ = net.Pipe()
		conn.Close()
	}
	c := &client{Conn: conn, closed: make(chan struct{})}
	t.Cleanup(func() { conn.Close() })
	go func() {
		defer close(c.closed)
		buf := make([]byte, 64<<10)
		for {
			c.paused.Lock()
			c.paused.Unlock()
			n, err := conn.Read(buf)
			c.mu.Lock()
			if len(c.head) < 100_000 {
				c.head = append(c.head, buf[:n]...)
			}
			c.total += n
			c.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	return c
}

func (c *client) send(s string) { io.WriteString(c, s) }

func (c *client) received() (string, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return string(c.head), c.total
}

func (c *client) waitFor(t *testing.T, text string) {
	t.Helper()
	deadline := time.Now().Add(closeLimit)
	for {
		if head, _ := c.received(); strings.Contains(head, text) {
			return
		}
		select {
		case <-c.closed:
			if head, _ := c.received(); strings.Contains(head, text) {
				return
			}
			t.Errorf("closed before %q", text)
			return
		case <-time.After(10 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			t.Errorf("never received %q", text)
			return
		}
	}
}

// drip sends a byte now and then, which an inactivity timeout would never catch.
func (c *client) drip(text string) {
	go func() {
		for i := 0; ; i++ {
			if _, err := c.Write([]byte{text[i%len(text)]}); err != nil {
				return
			}
			select {
			case <-c.closed:
				return
			case <-time.After(100 * time.Millisecond):
			}
		}
	}()
}

func (c *client) assertDisconnected(t *testing.T, what string) {
	t.Helper()
	select {
	case <-c.closed:
	case <-time.After(closeLimit):
		t.Errorf("%s was not disconnected", what)
	}
}

func overBoth(t *testing.T, test func(t *testing.T, secure bool)) {
	for name, secure := range map[string]bool{"HTTP": false, "HTTPS": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			test(t, secure)
		})
	}
}

func TestHTTPAndHTTPSOnOnePort(t *testing.T) {
	_, address := start(t, Options{}, func(w http.ResponseWriter, r *http.Request) {
		scheme := "http"
		if r.TLS != nil {
			scheme = "https"
		}
		io.WriteString(w, scheme+" "+r.URL.Path+" "+r.Proto)
	})
	transport := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true}
	defer transport.CloseIdleConnections()
	for _, scheme := range []string{"http", "https"} {
		res, err := (&http.Client{Transport: transport}).Get(scheme + "://" + address + "/identity")
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if want := scheme + " /identity HTTP/1.1"; string(body) != want {
			t.Errorf("got %q, want %q", body, want)
		}
	}
}

func TestOldTLSIsRefused(t *testing.T) {
	_, address := start(t, Options{}, ok)
	_, err := tls.Dial("tcp", address, &tls.Config{InsecureSkipVerify: true, MaxVersion: tls.VersionTLS11,
		MinVersion: tls.VersionTLS10})
	if err == nil {
		t.Error("TLS 1.1 was accepted")
	}
}

func TestCertificateReplacedWhileRunning(t *testing.T) {
	s, address := start(t, Options{}, ok)
	peer := func() *x509.Certificate {
		t.Helper()
		conn, err := tls.Dial("tcp", address, &tls.Config{InsecureSkipVerify: true})
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		return conn.ConnectionState().PeerCertificates[0]
	}
	first := peer()
	if first.Subject.CommonName != "localhost" || first.VerifyHostname("127.0.0.1") != nil || s.HasRealCert() {
		t.Error("unexpected self-signed certificate", first.Subject)
	}

	next, err := selfSigned("*.abcd.plex.direct")
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalPKCS8PrivateKey(next.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	encode := func(kind string, der []byte) string {
		var out bytes.Buffer
		pem.Encode(&out, &pem.Block{Type: kind, Bytes: der})
		return out.String()
	}
	certPEM, keyPEM := encode("CERTIFICATE", next.Certificate[0]), encode("PRIVATE KEY", key)

	if s.SetCertificate(certPEM, "nonsense") == nil || peer().Subject.CommonName != "localhost" || s.HasRealCert() {
		t.Error("a bad key replaced the certificate")
	}
	if err := s.SetCertificate(certPEM, keyPEM); err != nil {
		t.Fatal(err)
	}
	if got := peer().Subject.CommonName; got != "*.abcd.plex.direct" || !s.HasRealCert() {
		t.Error("not replaced:", got)
	}

	// A stored certificate is served from the start; an unusable one is not.
	for keyPEM, real := range map[string]bool{keyPEM: true, "nonsense": false} {
		other, err := New(Options{Log: slog.New(slog.DiscardHandler), CertPEM: certPEM, KeyPEM: keyPEM})
		if err != nil || other.HasRealCert() != real {
			t.Error(real, err)
		}
	}
}

func TestSilentConnectionsAreDroppedButNotSlowOnes(t *testing.T) {
	_, address := start(t, Options{FirstByteTimeout: 200 * time.Millisecond}, ok)
	open(t, address, false).assertDisconnected(t, "silence")

	slow := open(t, address, false)
	slow.send("GET / HTTP/1.1\r\n")
	time.Sleep(500 * time.Millisecond)
	slow.send("Host: localhost\r\nConnection: close\r\n\r\n")
	slow.waitFor(t, "HTTP/1.1 200")
}

func TestUnfinishedRequestsAreDisconnected(t *testing.T) {
	overBoth(t, func(t *testing.T, secure bool) {
		_, address := start(t, fast, func(w http.ResponseWriter, r *http.Request) {
			// Answers early when asked to, leaving the body unread; otherwise waits for all of it.
			if r.URL.Path == "/early" {
				io.WriteString(w, "early")
			} else if _, err := io.Copy(io.Discard, r.Body); err == nil {
				io.WriteString(w, "ok")
			}
		})
		second := func(then func(*client)) func(*client) {
			return func(c *client) {
				c.send(get)
				c.waitFor(t, "ok")
				then(c)
			}
		}
		cases := map[string]func(*client){
			"silence":            func(*client) {},
			"half headers":       func(c *client) { c.send(halfHeader) },
			"dripped headers":    func(c *client) { c.drip(halfHeader) },
			"unfinished body":    func(c *client) { c.send(halfBody) },
			"dripped body":       func(c *client) { c.send(halfBody); c.drip("a") },
			"body after answer":  func(c *client) { c.send(strings.Replace(halfBody, "/", "/early", 1)); c.drip("a") },
			"half second":        second(func(c *client) { c.send(halfHeader) }),
			"dripped second":     second(func(c *client) { c.drip(halfHeader) }),
			"blank lines":        second(func(c *client) { c.drip("\r\n") }),
			"unfinished 2nd":     second(func(c *client) { c.send(halfBody) }),
			"partial hello":      func(c *client) { c.send(partialHello) },
			"dripped hello":      func(c *client) { c.send(partialHello); c.drip("a") },
			"TLS then silence":   func(*client) {},
			"silent after hello": func(c *client) { c.send(partialHello[:1]) },
		}
		var wg sync.WaitGroup
		for name, act := range cases {
			// The hello cases are on a plain connection, and only need doing once.
			hello := strings.Contains(name, "hello")
			if (hello && !secure) || (name == "TLS then silence" && !secure) {
				continue
			}
			c := open(t, address, secure && !hello)
			wg.Go(func() {
				act(c)
				c.assertDisconnected(t, name)
			})
		}
		wg.Wait()
	})
}

func TestIdleKeepAliveConnectionsAreClosed(t *testing.T) {
	overBoth(t, func(t *testing.T, secure bool) {
		// The headers timeout is out of the way, so only that for idleness can close it in time.
		o := fast
		o.HeadersTimeout = time.Minute
		_, address := start(t, o, ok)
		c := open(t, address, secure)
		c.send(get)
		c.waitFor(t, "ok")
		time.Sleep(100 * time.Millisecond)
		c.send(get)
		time.Sleep(100 * time.Millisecond)
		if head, _ := c.received(); strings.Count(head, "200 OK") != 2 {
			t.Error("not reused:", head)
		}
		c.assertDisconnected(t, "an idle connection")
	})
}

func TestResponsesInProgressAreNeverCut(t *testing.T) {
	const size = 32 << 20
	overBoth(t, func(t *testing.T, secure bool) {
		_, address := start(t, fast, func(w http.ResponseWriter, r *http.Request) {
			flush := http.NewResponseController(w).Flush
			switch r.URL.Path {
			case "/big":
				w.Header().Set("Content-Length", strconv.Itoa(size))
				w.Write(make([]byte, size))
			case "/late":
				time.Sleep(longer)
				io.WriteString(w, "late-done")
			case "/posted":
				io.Copy(io.Discard, r.Body)
				time.Sleep(longer)
				io.WriteString(w, "posted-done")
			case "/stream":
				for end := time.Now().Add(longer); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
					io.WriteString(w, ".")
					flush()
				}
				io.WriteString(w, "stream-done")
			case "/quiet":
				// Nothing moves in either direction, as with an event stream between keepalives.
				io.WriteString(w, "start")
				flush()
				select {
				case <-time.After(longer):
					io.WriteString(w, "quiet-done")
				case <-r.Context().Done():
				}
			default:
				ok(w, r)
			}
		})
		var wg sync.WaitGroup
		for _, name := range []string{"late", "posted", "stream", "quiet", "big"} {
			for _, reused := range []bool{false, true} {
				c := open(t, address, secure)
				wg.Go(func() {
					if reused {
						c.send(get)
						c.waitFor(t, "ok")
					}
					request := strings.Replace(get, "/", "/"+name, 1)
					if name == "posted" {
						request = "POST /posted HTTP/1.1\r\nHost: localhost\r\nContent-Length: 3\r\n\r\nabc"
					}
					if name != "big" {
						c.send(request)
						c.waitFor(t, name+"-done")
						return
					}
					// A paused player: reads nothing for a long time, then carries on.
					_, before := c.received()
					c.paused.Lock()
					c.send(request)
					time.Sleep(longer)
					c.paused.Unlock()
					for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(20 * time.Millisecond) {
						if _, total := c.received(); total-before > size {
							return
						} else if time.Now().After(deadline) {
							t.Errorf("only %d bytes arrived", total-before)
							return
						}
					}
				})
			}
		}
		wg.Wait()
	})
}

func TestCloseIsPromptWithEveryKindOfConnection(t *testing.T) {
	overBoth(t, func(t *testing.T, secure bool) {
		// Default timeouts, so that nothing expires by itself.
		s, address := start(t, Options{}, func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/stream":
				io.WriteString(w, "streaming")
				http.NewResponseController(w).Flush()
				<-r.Context().Done()
			case r.Method == http.MethodGet:
				ok(w, r)
			default:
				io.Copy(io.Discard, r.Body)
			}
		})
		var clients []*client
		send := func(payload string, secure bool) *client {
			c := open(t, address, secure)
			clients = append(clients, c)
			c.send(payload)
			return c
		}
		send("", false) // not yet known to net/http
		send("", secure)
		send(halfHeader, secure)
		send(halfBody, secure)
		send(get, secure).waitFor(t, "ok")
		send(strings.Replace(get, "/", "/stream", 1), secure).waitFor(t, "streaming")
		send(partialHello, false)
		time.Sleep(100 * time.Millisecond)

		began := time.Now()
		s.Close()
		if time.Since(began) > 3*time.Second {
			t.Error("Close was slow")
		}
		for _, c := range clients {
			c.assertDisconnected(t, "a client of a closed server")
		}
	})
}

func TestConnectionsBeyondTheLimitAreRefused(t *testing.T) {
	s, address := start(t, Options{MaxConnections: 2}, ok)
	held := []*client{open(t, address, false), open(t, address, false)}
	open(t, address, false).assertDisconnected(t, "a connection over the limit")
	for _, c := range held {
		select {
		case <-c.closed:
			t.Error("an earlier connection was closed")
		default:
		}
		c.Close()
	}
	// Closed ones make room.
	for deadline := time.Now().Add(closeLimit); ; time.Sleep(10 * time.Millisecond) {
		s.mu.Lock()
		n := len(s.conns)
		s.mu.Unlock()
		if n == 0 {
			break
		} else if time.Now().After(deadline) {
			t.Fatal(n, "connections are still counted")
		}
	}
	c := open(t, address, false)
	c.send(get)
	c.waitFor(t, "200 OK")
}

func TestLargeHeadersAreRefused(t *testing.T) {
	_, address := start(t, Options{}, ok)
	c := open(t, address, false)
	c.send("GET / HTTP/1.1\r\nHost: localhost\r\nX-Big: " + strings.Repeat("a", 40<<10) + "\r\n\r\n")
	c.waitFor(t, "431")
}
