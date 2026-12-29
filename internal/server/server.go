// Package server is the network side: HTTP and HTTPS on one port, the limits on connections, and the
// parsing of request targets.
package server

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	firstByteTimeout = 15 * time.Second
	headersTimeout   = 30 * time.Second
	requestTimeout   = 60 * time.Second
	keepAliveTimeout = 65 * time.Second
	// Room for dozens of clients holding ten to twenty connections each (artwork is fetched in
	// parallel), while leaving descriptors for upstream requests where the limit is 1024.
	maxConnections   = 512
	maxHeaderBytes   = 16 << 10
	dropWarnInterval = time.Minute

	tlsHandshake = 0x16 // the first byte of a TLS connection
)

// Options configure a Server. A zero duration or limit takes its default.
type Options struct {
	Handler http.Handler
	Log     *slog.Logger

	// The certificate to start with. Without a usable one a self-signed one is made.
	CertPEM, KeyPEM string
	// FallbackName is the common name of the self-signed certificate.
	FallbackName string

	// FirstByteTimeout is how long a new connection may stay silent.
	FirstByteTimeout time.Duration
	// HeadersTimeout is how long a new connection has to finish its TLS handshake and first request
	// headers, and a later request its headers.
	HeadersTimeout time.Duration
	// RequestTimeout is how long a request body may take to arrive after its headers.
	RequestTimeout time.Duration
	// KeepAliveTimeout is how long an idle connection is kept.
	KeepAliveTimeout time.Duration
	MaxConnections   int
}

// Server serves HTTP and HTTPS on one port, telling them apart by the first byte, as Plex Media Server
// does on port 32400. A response in progress is never cut off, however long it takes.
type Server struct {
	log     *slog.Logger
	options Options
	http    *http.Server
	tls     *tls.Config
	cert    atomic.Pointer[certificate]

	ready chan net.Conn // connections whose kind is known
	done  chan struct{} // closed by stop
	stop  func()

	mu           sync.Mutex
	closed       bool
	listener     net.Listener
	conns        map[*conn]struct{}
	lastDropWarn time.Time
}

// New returns a server which is not yet listening.
func New(o Options) (*Server, error) {
	def := func(d *time.Duration, fallback time.Duration) {
		if *d == 0 {
			*d = fallback
		}
	}
	def(&o.FirstByteTimeout, firstByteTimeout)
	def(&o.HeadersTimeout, headersTimeout)
	def(&o.RequestTimeout, requestTimeout)
	def(&o.KeepAliveTimeout, keepAliveTimeout)
	if o.MaxConnections == 0 {
		o.MaxConnections = maxConnections
	}

	s := &Server{
		log: o.Log, options: o,
		ready: make(chan net.Conn), done: make(chan struct{}),
		conns: map[*conn]struct{}{},
	}
	s.stop = sync.OnceFunc(func() { close(s.done) })
	if o.CertPEM != "" && o.KeyPEM != "" {
		if err := s.load(o.CertPEM, o.KeyPEM); err != nil {
			s.log.Warn("The stored certificate cannot be used", "err", err)
		}
	}
	if s.cert.Load() == nil {
		own, err := selfSigned(o.FallbackName)
		if err != nil {
			return nil, err
		}
		s.cert.Store(&certificate{Certificate: own, selfSigned: true})
	}
	s.tls = &tls.Config{
		MinVersion: tls.VersionTLS12,
		NextProtos: []string{"http/1.1"},
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return &s.cert.Load().Certificate, nil
		},
	}

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	s.http = &http.Server{
		Handler:   s.handler(o.Handler),
		Protocols: protocols,
		// No ReadTimeout or WriteTimeout: handler() bounds a body, and nothing bounds a response.
		ReadHeaderTimeout:            o.HeadersTimeout,
		IdleTimeout:                  o.KeepAliveTimeout,
		MaxHeaderBytes:               maxHeaderBytes,
		DisableGeneralOptionsHandler: true, // "OPTIONS *" needs the CORS headers too
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			if t, ok := c.(*tls.Conn); ok {
				c = t.NetConn()
			}
			return context.WithValue(ctx, connKey{}, c)
		},
		ErrorLog: log.New(errorLog{s.log}, "", 0),
	}
	return s, nil
}

type connKey struct{}

func (s *Server) handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, ok := r.Context().Value(connKey{}).(*conn); ok {
			c.headers.Stop() // the first request has arrived
		}
		if r.Body != http.NoBody {
			// Lifted by net/http once the body has been read to its end.
			http.NewResponseController(w).SetReadDeadline(time.Now().Add(s.options.RequestTimeout))
		}
		next.ServeHTTP(w, r)
	})
}

// errorLog receives what net/http has to say. Failed handshakes are the client's affair.
type errorLog struct{ log *slog.Logger }

func (e errorLog) Write(p []byte) (int, error) {
	message := strings.TrimSpace(string(p))
	level := slog.LevelWarn
	if strings.HasPrefix(message, "http: TLS handshake error") {
		level = slog.LevelDebug
	}
	e.log.Log(context.Background(), level, message)
	return len(p), nil
}

// Serve accepts connections on l until Close, and then returns http.ErrServerClosed.
func (s *Server) Serve(l net.Listener) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		l.Close()
		return http.ErrServerClosed
	}
	s.listener = l
	s.mu.Unlock()
	go s.accept(l)
	return s.http.Serve(queue{s, l.Addr()})
}

// Close stops accepting and cuts every connection, whatever it is doing.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	listener := s.listener
	conns := make([]*conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()

	// This closes the queue, and so done, having noted that Serve is to return ErrServerClosed.
	err := s.http.Close()
	s.stop() // in case Serve was never called
	if listener != nil {
		listener.Close()
	}
	// net/http does not know of those whose first byte is awaited.
	for _, c := range conns {
		c.Close()
	}
	return err
}

func (s *Server) accept(l net.Listener) {
	var delay time.Duration
	for {
		raw, err := l.Accept()
		if err != nil {
			select {
			case <-s.done:
				return
			default:
			}
			// Such as running out of descriptors. Wait rather than spin, and carry on.
			delay = min(max(2*delay, 5*time.Millisecond), time.Second)
			s.log.Error("Server error", "err", err)
			select {
			case <-s.done:
				return
			case <-time.After(delay):
			}
			continue
		}
		delay = 0
		if c := s.track(raw); c != nil {
			go s.sniff(c)
		}
	}
}

// track takes on a connection, or closes it if there are too many already.
func (s *Server) track(raw net.Conn) *conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.conns) >= s.options.MaxConnections {
		if !s.closed && time.Since(s.lastDropWarn) >= dropWarnInterval {
			s.lastDropWarn = time.Now()
			s.log.Warn("Refused a connection: too many are open", "max", s.options.MaxConnections)
		}
		raw.Close()
		return nil
	}
	c := &conn{Conn: raw, server: s}
	s.conns[c] = struct{}{}
	// A deadline, not an inactivity timeout: it covers the ClientHello, the handshake and the headers.
	c.headers = time.AfterFunc(s.options.HeadersTimeout, c.drop)
	return c
}

// sniff reads the first byte and passes the connection on as HTTP or HTTPS.
func (s *Server) sniff(c *conn) {
	first := make([]byte, 1)
	c.SetReadDeadline(time.Now().Add(s.options.FirstByteTimeout))
	if _, err := io.ReadFull(c.Conn, first); err != nil {
		c.Close()
		return
	}
	c.SetReadDeadline(time.Time{})
	c.first = first

	var next net.Conn = c
	if first[0] == tlsHandshake {
		next = tls.Server(c, s.tls)
	}
	select {
	case s.ready <- next:
	case <-s.done:
		c.Close()
	}
}

// queue is the listener which net/http sees.
type queue struct {
	server *Server
	addr   net.Addr
}

func (q queue) Accept() (net.Conn, error) {
	select {
	case c := <-q.server.ready:
		return c, nil
	case <-q.server.done:
		return nil, net.ErrClosed
	}
}

func (q queue) Addr() net.Addr { return q.addr }

// Close is called by http.Server.Close, which then waits for Accept to return.
func (q queue) Close() error {
	q.server.stop()
	return nil
}

// conn is an accepted connection, which gives back the byte sniff took.
type conn struct {
	net.Conn
	server  *Server
	first   []byte
	headers *time.Timer // runs until the first request's headers have arrived
	once    sync.Once
}

func (c *conn) Read(p []byte) (int, error) {
	if len(c.first) > 0 {
		n := copy(p, c.first)
		c.first = c.first[n:]
		return n, nil
	}
	return c.Conn.Read(p)
}

func (c *conn) Close() error {
	c.headers.Stop()
	c.drop()
	return nil
}

func (c *conn) drop() {
	c.once.Do(func() {
		c.server.mu.Lock()
		delete(c.server.conns, c)
		c.server.mu.Unlock()
		c.Conn.Close()
	})
}

// CloseWrite lets net/http finish a response before closing on a client which is still sending.
func (c *conn) CloseWrite() error {
	if w, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return w.CloseWrite()
	}
	return nil
}

// ReadFrom keeps sendfile for files sent over plain HTTP.
func (c *conn) ReadFrom(r io.Reader) (int64, error) { return io.Copy(c.Conn, r) }
