package playback

import (
	"cmp"
	"context"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
)

const (
	// A HEAD is not left waiting on a slow upstream.
	headTimeout = 6 * time.Second
	// Jellyfin's size is not trusted for a Content-Length below this.
	minHeadSize = 100_000
)

var mediaType = regexp.MustCompile(`(?i)^(?:video|audio)/`)

// directContentType is the upstream type if it is of video or audio, and otherwise the fallback.
func directContentType(upstream, fallback string) string {
	if clean := strings.TrimSpace(upstream); mediaType.MatchString(clean) {
		return clean
	}
	return fallback
}

var containerTypes = map[string]string{"mp4": "video/mp4", "mkv": "video/x-matroska", "webm": "video/webm"}

// part serves a file as it is.
func (p *Playback) part(w http.ResponseWriter, r *plexapi.Request) error {
	if r.Method == http.MethodPut || r.Method == http.MethodPost {
		return fail(w, http.StatusNotFound, "Not Found") // track selection is not yet handled
	}
	partID := r.Match[1]
	id, ok := p.Store.JellyfinID(partID)
	if !ok {
		return fail(w, http.StatusNotFound, "Part not found")
	}
	// Looked up as the user, before the API key is used on the file.
	item, err := p.Jellyfin.Item(r.Context(), id)
	if err != nil {
		return err
	}
	var sourceID, container, path string
	var size, ticks int64
	if len(item.MediaSources) > 0 {
		source := item.MediaSources[0]
		sourceID, container, path = source.ID, source.Container, source.Path
		size, ticks = source.Size, source.RunTimeTicks
	}
	sourceID = cmp.Or(sourceID, id)
	contentType := cmp.Or(containerTypes[library.NormalizeContainer(cmp.Or(container, item.Container),
		cmp.Or(path, item.Path))], "application/octet-stream")
	h := w.Header()

	if r.Method == http.MethodHead {
		ctx, cancel := context.WithTimeout(r.Context(), headTimeout)
		defer cancel()
		res, err := p.Jellyfin.Video(ctx, http.MethodHead, id, sourceID, "")
		h.Set("Accept-Ranges", "bytes")
		if err != nil {
			h.Set("Content-Type", contentType)
			if size >= minHeadSize {
				h.Set("Content-Length", strconv.FormatInt(size, 10))
			}
			w.WriteHeader(http.StatusOK)
			return nil
		}
		res.Body.Close()
		h.Set("Content-Type", directContentType(res.Header.Get("Content-Type"), contentType))
		if length := res.Header.Get("Content-Length"); length != "" {
			h.Set("Content-Length", length)
		}
		status := res.StatusCode
		if status >= 200 && status <= 299 {
			status = http.StatusOK
		}
		w.WriteHeader(status)
		return nil
	}

	// The request's context ends, and with it the upstream stream, when the client leaves.
	res, err := p.Jellyfin.Video(r.Context(), http.MethodGet, id, sourceID, r.Header.Get("Range"))
	if err != nil {
		if r.Context().Err() == nil {
			p.Log.Warn("Direct stream error", "partId", partID, "err", sanitizeURLs(err.Error()))
		}
		return fail(w, http.StatusBadGateway, "Direct stream proxy error")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fail(w, res.StatusCode, "Upstream stream failed")
	}

	h.Set("Content-Type", directContentType(res.Header.Get("Content-Type"), contentType))
	h.Set("Accept-Ranges", cmp.Or(res.Header.Get("Accept-Ranges"), "bytes"))
	for _, name := range []string{"Content-Length", "Content-Range"} {
		if value := res.Header.Get(name); value != "" {
			h.Set(name, value)
		}
	}

	p.Sessions.Playing(Activity{
		SessionID: r.ClientID + ":" + partID, RatingKey: partID, ItemID: id, Title: item.Name,
		ClientID: r.ClientID, Product: cmp.Or(r.Product, "Plex"), Platform: cmp.Or(r.Platform, "Unknown"),
		State: "playing", Mode: DirectPlay,
		DurationMs: library.TicksToMs(cmp.Or(ticks, item.RunTimeTicks)),
	})

	w.WriteHeader(res.StatusCode)
	http.NewResponseController(w).Flush() // the body may be slow to start
	if _, err := io.Copy(w, res.Body); err != nil {
		// Dropping the connection is what tells the client that it did not get everything.
		panic(http.ErrAbortHandler)
	}
	return nil
}
