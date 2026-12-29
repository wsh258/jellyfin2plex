package admin

import (
	"net"
	"net/http"
	"sync"
	"time"
)

const (
	headersTimeout = 30 * time.Second
	requestTimeout = 60 * time.Second
	maxConnections = 64
)

// NewServer serves handler with limits on time and connections. Serve it on a listener of Limit.
func NewServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: headersTimeout,
		ReadTimeout:       requestTimeout,
		// Nothing here is large or slow, so a client which does not read is dropped too.
		WriteTimeout:   requestTimeout,
		IdleTimeout:    requestTimeout,
		MaxHeaderBytes: 16 << 10,
	}
}

// Limit closes at once any connection accepted while 64 are open.
func Limit(l net.Listener) net.Listener {
	return &limited{Listener: l, open: make(chan struct{}, maxConnections)}
}

type limited struct {
	net.Listener
	open chan struct{}
}

func (l *limited) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		select {
		case l.open <- struct{}{}:
			return &slot{Conn: c, free: sync.OnceFunc(func() { <-l.open })}, nil
		default:
			c.Close()
		}
	}
}

type slot struct {
	net.Conn
	free func()
}

func (s *slot) Close() error {
	defer s.free()
	return s.Conn.Close()
}
