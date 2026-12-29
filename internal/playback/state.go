package playback

import (
	"cmp"
	"net/http"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const ticksPerMs = 10_000

// timeline lists what a client says it is playing, and passes its progress on to Jellyfin.
func (p *Playback) timeline(w http.ResponseWriter, r *plexapi.Request) error {
	ratingKey := strings.TrimSpace(r.Query.Get("ratingKey")) // a known one is then short
	if ratingKey == "" {
		return ok(w)
	}
	itemID, known := p.Store.JellyfinID(ratingKey)
	if !known || !p.Jellyfin.CanAccess(r.Context(), itemID) {
		return ok(w)
	}
	state := strings.ToLower(r.Query.Get("state"))
	positionMs := int64(parseInt(r.Query.Get("time")))
	id := cmp.Or(r.SessionID, r.ClientID+":"+ratingKey)
	next := report{kind: progressed, itemID: itemID, ticks: max(0, positionMs) * ticksPerMs}

	// The stream may be listed under another ID, as a browser's media requests carry no session identifier.
	stream, superseded := p.Sessions.Supersede(r.ClientID, ratingKey, id)
	if state == "stopped" {
		p.Sessions.Unlist(id)
		next.kind = stopped
		var before *reported
		next.as, before = p.Sessions.Report(id, r.ClientID, itemID, true)
		p.leave(id, before)
		p.reports.add(Key(id), next)
		return ok(w)
	}
	if state != "paused" && state != "buffering" {
		state = "playing"
	}
	next.paused = state == "paused"
	existing, listed := p.Sessions.Activity(id)
	if superseded {
		existing.Title, existing.Mode = stream.Title, stream.Mode
		existing.DurationMs = cmp.Or(existing.DurationMs, stream.DurationMs)
	}
	p.Sessions.Playing(Activity{
		SessionID: id, RatingKey: ratingKey, ItemID: itemID, Title: cmp.Or(existing.Title, "Item "+ratingKey),
		ClientID: r.ClientID, Product: cmp.Or(r.Product, "Plex"), Platform: cmp.Or(r.Platform, "Unknown"),
		State: state, Mode: cmp.Or(existing.Mode, DirectPlay), PositionMs: positionMs,
		DurationMs: cmp.Or(int64(parseInt(r.Query.Get("duration"))), existing.DurationMs),
	})
	as, before := p.Sessions.Report(id, r.ClientID, itemID, false)
	p.leave(id, before)
	next.as = as
	if !listed || before != nil {
		p.reports.add(Key(id), report{kind: started, itemID: itemID, as: as})
	}
	p.reports.add(Key(id), next)
	return ok(w)
}

// leave ends an earlier report of a session, if there is one to end.
func (p *Playback) leave(id string, before *reported) {
	if before != nil {
		p.reports.add(Key(id), report{kind: left, itemID: before.itemID, as: before.as})
	}
}

// scrobble marks an item as watched or, for unscrobble, as unwatched.
func (p *Playback) scrobble(w http.ResponseWriter, r *plexapi.Request) error {
	key := r.Query.Get("key")
	if key == "" {
		return fail(w, http.StatusBadRequest, "Missing key")
	}
	if id, known := p.Store.JellyfinID(key); known && p.Jellyfin.CanAccess(r.Context(), id) {
		if err := p.Jellyfin.MarkPlayed(r.Context(), id, r.Match[1] == ""); err != nil {
			p.Log.Warn("Failed to mark an item", "ratingKey", clip(key), "err", sanitizeURLs(err.Error()))
		}
	}
	return ok(w)
}

// selectTracks records which audio and subtitle tracks are wanted of a part.
func (p *Playback) selectTracks(w http.ResponseWriter, r *plexapi.Request) error {
	partID := r.Match[1]
	id, known := p.Store.JellyfinID(partID)
	if !known || !p.Jellyfin.CanAccess(r.Context(), id) {
		return fail(w, http.StatusNotFound, "Part not found")
	}
	var patch store.TrackSelection
	if raw, given := param(r, "audioStreamID"); given {
		if _, index, ok := library.ParseStreamID(raw); ok {
			patch.AudioStreamIndex = &index
		}
	}
	if raw, given := param(r, "subtitleStreamID"); given {
		if raw == "" || raw == "0" || raw == "-1" {
			patch.SubtitleStreamIndex = new(-1)
		} else if _, index, ok := library.ParseStreamID(raw); ok {
			patch.SubtitleStreamIndex = &index
		}
	}
	p.Store.SetTrackSelection(partID, patch)
	return ok(w)
}
