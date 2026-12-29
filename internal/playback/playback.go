package playback

import (
	"context"
	"crypto/rand"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

// Options are what playback needs.
type Options struct {
	Store    *store.Store
	Jellyfin *jellyfin.Client
	Library  *library.Library
	Log      *slog.Logger
	// Watch reports whether a Plex token which was let in still is.
	Watch func(token string) func() bool
	// ASSSidecar reports whether ASS subtitles are sent beside the video rather than burnt into it.
	ASSSidecar func() bool
}

// Playback answers the requests which play things.
type Playback struct {
	Options
	Sessions *Sessions

	signingKey [32]byte // of the URLs in playlists
	segments   *segmentCache
	reports    *reporter
	warming    chan struct{}   // one for each subtitle being asked for ahead of time
	ctx        context.Context // ends when closed
	cancel     context.CancelFunc
}

// New returns a Playback, which is to be closed.
func New(o Options) *Playback {
	p := &Playback{Options: o, Sessions: NewSessions(o.Watch), segments: newSegmentCache(segmentCacheBytes)}
	rand.Read(p.signingKey[:])
	p.reports = newReporter(o.Jellyfin, o.Log)
	p.warming = make(chan struct{}, maxWarming)
	p.ctx, p.cancel = context.WithCancel(context.Background())
	return p
}

// Close ends every session, and sends the watch state which is waiting.
func (p *Playback) Close() {
	p.cancel()
	p.reports.close()
	p.Sessions.Close()
}

// Transcodes counts the sessions which are not direct play.
func (p *Playback) Transcodes() int {
	n := 0
	for _, a := range p.Sessions.List() {
		if a.Mode != DirectPlay {
			n++
		}
	}
	return n
}

const universal = `/(?:video|music|audio)/:/transcode/universal/`

// Register adds the playback routes.
func (p *Playback) Register(api *plexapi.API) {
	api.Handle(universal+`decision`, p.decision)
	api.Handle(universal+`ping`, p.ping)
	api.Handle(universal+`stop`, p.stopSessions)
	api.Handle(universal+`start\.m3u8`, p.startHLS)
	api.Handle(universal+`start\.mpd`, p.startDASH)
	api.HandlePublic(universal+`session/([^/]+)/(.+)`, p.asset, http.MethodGet, http.MethodHead)
	api.Handle(`/status/sessions`, p.status)
	api.Handle(`/:/(?:timeline|progress)`, p.timeline)
	api.Handle(`/:/(un)?scrobble`, p.scrobble)
	api.Handle(`/library/streams/([0-9]+)`, p.streamSubtitle)
	api.Handle(`/(?:video|music|audio|subtitles)/:/transcode/universal/(?:subtitles|start)`, p.transcodeSubtitles)
	api.Handle(`/library/parts/([0-9]+)(?:/[0-9]+(?:/[^/]*)?|/[^/]*)?`, p.part)
}

func fail(w http.ResponseWriter, status int, message string) error {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	w.Write([]byte(message))
	return nil
}

func ok(w http.ResponseWriter) error {
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(http.StatusOK)
	return nil
}

// requested are the sessions a ping or a stop names.
func requested(r *plexapi.Request) []string {
	var ids []string
	for _, id := range []string{r.Query.Get("session"), r.SessionID} {
		if id = strings.TrimSpace(id); id != "" && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids
}

func (p *Playback) ping(w http.ResponseWriter, r *plexapi.Request) error {
	for _, id := range requested(r) {
		p.Sessions.Touch(id)
	}
	return ok(w)
}

func (p *Playback) stopSessions(w http.ResponseWriter, r *plexapi.Request) error {
	for _, id := range requested(r) {
		p.Sessions.Stop(id)
	}
	return ok(w)
}

type sessionList struct {
	Size     int           `xml:"size,attr" json:"size"`
	Metadata []sessionItem `xml:"Video" json:"Metadata"`
}

type sessionItem struct {
	RatingKey  string      `xml:"ratingKey,attr" json:"ratingKey"`
	Key        string      `xml:"key,attr" json:"key"`
	Title      string      `xml:"title,attr" json:"title"`
	Type       string      `xml:"type,attr" json:"type"`
	ViewOffset int64       `xml:"viewOffset,attr" json:"viewOffset"`
	Duration   int64       `xml:"duration,attr" json:"duration"`
	SessionKey string      `xml:"sessionKey,attr" json:"sessionKey"`
	Player     player      `xml:"Player" json:"Player"`
	Session    sessionInfo `xml:"Session" json:"Session"`
}

type player struct {
	MachineIdentifier string `xml:"machineIdentifier,attr" json:"machineIdentifier"`
	Platform          string `xml:"platform,attr" json:"platform"`
	Product           string `xml:"product,attr" json:"product"`
	State             string `xml:"state,attr" json:"state"`
}

type sessionInfo struct {
	ID        string `xml:"id,attr" json:"id"`
	Bandwidth int    `xml:"bandwidth,attr" json:"bandwidth"`
	Location  string `xml:"location,attr" json:"location"`
}

func (p *Playback) status(w http.ResponseWriter, r *plexapi.Request) error {
	list := p.Sessions.List()
	body := sessionList{Size: len(list), Metadata: make([]sessionItem, len(list))}
	for i, a := range list {
		id := a.SessionID
		if a.Mode != DirectPlay {
			id = SanitizeID(id) // as it is in the URLs
		}
		body.Metadata[i] = sessionItem{
			RatingKey: a.RatingKey, Key: "/library/metadata/" + a.RatingKey, Title: a.Title, Type: "movie",
			ViewOffset: a.PositionMs, Duration: a.DurationMs, SessionKey: id,
			Player:  player{a.ClientID, a.Platform, a.Product, a.State},
			Session: sessionInfo{ID: id, Location: "lan"},
		}
	}
	return plexapi.Send(w, r.Request, body)
}
