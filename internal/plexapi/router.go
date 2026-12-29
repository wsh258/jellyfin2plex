package plexapi

import (
	"cmp"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

// Authenticator says whether a token may use the server.
type Authenticator interface {
	Authenticate(ctx context.Context, token, remoteIP string) bool
	// Watch returns a report of whether a token which was let in still is, for access which outlives its
	// request.
	Watch(token string) func() bool
}

// RefuseAll is an Authenticator which lets nobody in.
type RefuseAll struct{}

// Authenticate implements Authenticator.
func (RefuseAll) Authenticate(context.Context, string, string) bool { return false }

// Watch implements Authenticator.
func (RefuseAll) Watch(string) func() bool { return func() bool { return false } }

// Options are what the API needs.
type Options struct {
	Config config.Config
	Store  *store.Store
	Log    *slog.Logger
	Auth   Authenticator // nil is RefuseAll

	// Sections are the library sections to offer; nil is those stored.
	Sections func(context.Context) ([]store.Section, error)
	// Transcodes counts the playback sessions which are not direct play; nil is none.
	Transcodes func() int
	// EventKeepalive is how often an event stream is written to and its access looked at; 0 is 20s.
	EventKeepalive time.Duration
}

// HandlerFunc answers a request. An error wrapping server.ErrBadRequest becomes a 400, any other a 500.
type HandlerFunc func(w http.ResponseWriter, r *Request) error

type route struct {
	pattern *regexp.Regexp
	public  []string // the methods which need no token; "*" is all of them
	handle  HandlerFunc
}

// API is the handler of the Plex port. Every route needs a valid token unless registered as public.
type API struct {
	Options
	routes []route
}

// New returns the API with the server routes. Further routes are added with Handle and HandlePublic
// before serving.
func New(o Options) *API {
	if o.Auth == nil {
		o.Auth = RefuseAll{}
	}
	if o.Sections == nil {
		o.Sections = func(context.Context) ([]store.Section, error) { return o.Store.Sections(), nil }
	}
	if o.Transcodes == nil {
		o.Transcodes = func() int { return 0 }
	}
	o.EventKeepalive = cmp.Or(o.EventKeepalive, eventKeepalive)
	a := &API{Options: o}
	a.serverRoutes()
	return a
}

// Handle adds a route which needs a token. The pattern must match the whole normalised path; the first
// route added which matches is the one used.
func (a *API) Handle(pattern string, handle HandlerFunc) {
	a.routes = append(a.routes, route{pattern: compile(pattern), handle: handle})
}

// HandlePublic adds a route which needs no token for the methods given, or for any if "*". Other methods
// still need one.
func (a *API) HandlePublic(pattern string, handle HandlerFunc, method string, more ...string) {
	a.routes = append(a.routes, route{compile(pattern), append(more, method), handle})
}

func compile(pattern string) *regexp.Regexp { return regexp.MustCompile(`^(?:` + pattern + `)$`) }

// ServeHTTP implements http.Handler.
func (a *API) ServeHTTP(out http.ResponseWriter, r *http.Request) {
	w := &recorder{ResponseWriter: out}
	// Without the query, which may carry a token.
	path := r.URL.Path
	defer func() {
		switch p := recover(); {
		case p == nil:
		case p == http.ErrAbortHandler:
			panic(p)
		default:
			a.Log.Error("Unhandled request error", "method", r.Method, "path", path, "err", p)
			w.fail(http.StatusInternalServerError)
		}
	}()

	setCORSHeaders(w, r)
	// Malformed requests are refused before anything else, preflights included.
	target, err := server.ParseTarget(r)
	if err == nil {
		if r.Method == http.MethodOptions {
			sendEmpty(w)
			return
		}
		err = a.dispatch(w, newRequest(r, target))
	}
	switch {
	case err == nil:
	case errors.Is(err, server.ErrBadRequest):
		a.Log.Debug("Bad request", "method", r.Method, "err", err)
		w.fail(http.StatusBadRequest)
	default:
		a.Log.Error("Unhandled request error", "method", r.Method, "path", path, "err", err)
		w.fail(http.StatusInternalServerError)
	}
}

func (a *API) dispatch(w http.ResponseWriter, r *Request) error {
	var found *route
	for i := range a.routes {
		if m := a.routes[i].pattern.FindStringSubmatch(r.Path); m != nil {
			found, r.Match = &a.routes[i], m
			break
		}
	}
	a.Log.Debug("HTTP request", "method", r.Method, "pathname", r.Path, "client", r.client())

	public := found != nil && (slices.Contains(found.public, "*") || slices.Contains(found.public, r.Method))
	if !public && (r.Token == "" || !a.Auth.Authenticate(r.Context(), r.Token, r.RemoteIP)) {
		a.Log.Warn("Unauthorized Plex request", "method", r.Method, "pathname", r.Path, "client", r.client(),
			"hasToken", r.Token != "", "ip", r.RemoteIP)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, "<html><head><title>Unauthorized</title></head><body><h1>401 Unauthorized</h1></body></html>")
		return nil
	}
	if found == nil {
		a.Log.Warn("Unhandled Plex endpoint", "method", r.Method, "pathname", r.Path, "client", r.client())
		sendText(w, http.StatusNotFound, "Not Found")
		return nil
	}
	return found.handle(w, r)
}

// recorder notes whether a response has begun, after which a failure can only drop the connection.
type recorder struct {
	http.ResponseWriter
	started bool
}

func (w *recorder) WriteHeader(status int) {
	w.started = w.started || status >= 200
	w.ResponseWriter.WriteHeader(status)
}

func (w *recorder) Write(p []byte) (int, error) {
	w.started = true
	return w.ResponseWriter.Write(p)
}

// ReadFrom keeps sendfile available to the handlers which send files.
func (w *recorder) ReadFrom(r io.Reader) (int64, error) {
	w.started = true
	return io.Copy(w.ResponseWriter, r)
}

// Unwrap lets http.ResponseController reach the connection, to flush a stream.
func (w *recorder) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// FlushError is what http.ResponseController calls. A stream learns from it that its client has gone.
func (w *recorder) FlushError() error {
	w.started = true
	return http.NewResponseController(w.ResponseWriter).Flush()
}

// Flush implements http.Flusher.
func (w *recorder) Flush() { w.FlushError() }

func (w *recorder) fail(status int) {
	if w.started {
		panic(http.ErrAbortHandler)
	}
	sendText(w, status, http.StatusText(status))
}
