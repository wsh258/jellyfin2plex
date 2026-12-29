// Package admin is the page, on its own port, which shows the state of the server and claims it.
package admin

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/playback"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

//go:embed static
var static embed.FS

const (
	contentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
		"base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

	failingAddressesMax = 1000
	jellyfinInfoTTL     = time.Minute
	jellyfinTimeout     = 2 * time.Second
)

// Slows token guessing: each wrong token costs one, and requests without one or with the right one nothing.
var failureLimit = server.BucketLimit{Burst: 10, Refill: 6 * time.Second}

// The files of the page, by path.
var files = map[string]struct{ name, contentType string }{
	"/":           {"static/index.html", "text/html; charset=utf-8"},
	"/index.html": {"static/index.html", "text/html; charset=utf-8"},
	"/admin.js":   {"static/admin.js", "text/javascript; charset=utf-8"},
	"/admin.css":  {"static/admin.css", "text/css; charset=utf-8"},
}

// Options are what the page shows and acts on. All are required.
type Options struct {
	Token     string
	Config    config.Config
	Log       *slog.Logger
	Store     *store.Store
	Registrar *plextv.Registrar
	Jellyfin  *jellyfin.Client
	Sessions  func() []playback.Activity
	GDMActive func() bool
	RealCert  func() bool
}

type handler struct {
	Options

	mu       sync.Mutex // guards failures
	failures *server.AddressBuckets

	infoMu sync.Mutex
	info   jellyfin.SystemInfo
	infoAt time.Time
}

// New returns the handler of the admin port. Without a token it lets nothing in.
func New(o Options) http.Handler {
	return &handler{Options: o, failures: server.NewAddressBuckets(failureLimit, failingAddressesMax)}
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	header := w.Header()
	header.Set("Content-Security-Policy", contentSecurityPolicy)
	header.Set("X-Frame-Options", "DENY")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Referrer-Policy", "no-referrer")
	header.Set("Cache-Control", "no-store")

	if file, ok := files[r.URL.Path]; ok {
		body, err := static.ReadFile(file.name)
		if err != nil {
			http.Error(w, "Not Found", http.StatusNotFound)
			return
		}
		header.Set("Content-Type", file.contentType)
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(body))
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/api/") {
		http.Error(w, "Not Found", http.StatusNotFound)
		return
	}

	switch status, retry := h.authorise(r); status {
	case http.StatusTooManyRequests:
		seconds := strconv.Itoa(int(math.Ceil(retry.Seconds())))
		header.Set("Retry-After", seconds)
		refuse(w, status, "Too many wrong admin tokens from your address. Try again in "+seconds+" seconds.")
		return
	case http.StatusUnauthorized:
		refuse(w, status, "Unauthorized")
		return
	}
	// Block cross-site requests, including "simple" POSTs that browsers send without a preflight.
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		if !server.SameOrigin(r) {
			refuse(w, http.StatusForbidden, "Cross-origin request refused")
			return
		}
		kind, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
		if !strings.EqualFold(strings.TrimSpace(kind), "application/json") {
			refuse(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
			return
		}
	}

	switch r.Method + " " + r.URL.Path {
	case "GET /api/status":
		h.status(w, r)
	case "POST /api/pin/start":
		pin, err := h.Registrar.StartPINLogin(r.Context())
		if err != nil {
			h.fail(w, err)
			return
		}
		send(w, http.StatusOK, pin)
	case "POST /api/unclaim":
		h.Registrar.Unclaim()
		send(w, http.StatusOK, message{"Server unclaimed; it can now be claimed with another Plex account"})
	default:
		refuse(w, http.StatusNotFound, "Not found")
	}
}

// authorise returns 200, 401, or 429 with how long to wait.
func (h *handler) authorise(r *http.Request) (int, time.Duration) {
	var presented []string
	if bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
		presented = append(presented, strings.TrimSpace(bearer))
	}
	presented = append(presented, r.Header.Get("X-Admin-Token"))
	if h.Token == "" || strings.Join(presented, "") == "" {
		return http.StatusUnauthorized, 0
	}

	address, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		address = r.RemoteAddr
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	bucket := h.failures.Get(address, time.Now())
	// Not compared at all once empty, so that a guess made now tells nothing.
	if bucket.Left < 1 {
		return http.StatusTooManyRequests, time.Duration((1 - bucket.Left) * float64(failureLimit.Refill))
	}
	// Hashing first gives equal-length inputs, so the comparison time does not depend on the token.
	want := sha256.Sum256([]byte(h.Token))
	for _, token := range presented {
		got := sha256.Sum256([]byte(token))
		if token != "" && subtle.ConstantTimeCompare(got[:], want[:]) == 1 {
			return http.StatusOK, 0
		}
	}
	bucket.Left--
	h.failures.Set(address, bucket)
	return http.StatusUnauthorized, 0
}

type message struct {
	Message string `json:"message"`
}

type errorReply struct {
	Error string `json:"error"`
}

func send(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data) // a failure is the client having gone
}

func refuse(w http.ResponseWriter, status int, text string) {
	send(w, status, errorReply{text})
}

func (h *handler) fail(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	if errors.Is(err, plextv.ErrClaimed) || errors.Is(err, plextv.ErrCancelled) {
		status = http.StatusConflict
	}
	h.Log.Warn("Admin request failed", "err", err)
	refuse(w, status, logx.RedactText(err.Error()))
}
