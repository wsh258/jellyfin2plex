package library

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
)

const (
	maxImageSize = 2560
	imageTimeout = time.Minute
)

// size is the query for an image of at most the given dimensions; 0 is unlimited.
func size(width, height int) url.Values {
	params := url.Values{"quality": {"90"}}
	if width > 0 {
		params.Set("maxWidth", strconv.Itoa(min(width, maxImageSize)))
	}
	if height > 0 {
		params.Set("maxHeight", strconv.Itoa(min(height, maxImageSize)))
	}
	return params
}

// proxy passes on an image. id must have been checked against the user.
func (l *Library) proxy(w http.ResponseWriter, r *plexapi.Request, id, kind string, params url.Values) error {
	ctx, cancel := context.WithTimeout(r.Context(), imageTimeout)
	defer cancel()
	res, err := l.jellyfin.Image(ctx, id, kind, params)
	if err != nil {
		l.log.Warn("Image proxy failed", "err", err)
		return status(w, http.StatusBadGateway, "Image proxy failed")
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return notFound(w, "404")
	default:
		return status(w, http.StatusBadGateway, "502")
	}
	contentType := res.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "image/jpeg"
	}
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("Cache-Control", "public, max-age=86400")
	if res.ContentLength >= 0 {
		h.Set("Content-Length", strconv.FormatInt(res.ContentLength, 10))
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		if _, err := io.Copy(w, res.Body); err != nil {
			panic(http.ErrAbortHandler) // half an image must not look whole
		}
	}
	return nil
}

var imageKinds = map[string]string{
	"art": "Backdrop", "background": "Backdrop", "clearlogo": "Logo", "logo": "Logo", "banner": "Banner",
}

// itemImage serves the image of an item named by a client, if the user may see it.
func (l *Library) itemImage(w http.ResponseWriter, r *plexapi.Request, key, element string, width, height int) error {
	id, ok := l.itemID(key)
	if !ok || !l.jellyfin.CanAccess(r.Context(), id) {
		return notFound(w, "404")
	}
	kind, ok := imageKinds[strings.ToLower(element)]
	if !ok {
		kind = "Primary"
	}
	return l.proxy(w, r, id, kind, size(width, height))
}

func (l *Library) image(w http.ResponseWriter, r *plexapi.Request) error {
	return l.itemImage(w, r, r.Match[1], r.Match[2], 0, 0)
}

// sectionImage stands the first item of a section in for the section.
func (l *Library) sectionImage(w http.ResponseWriter, r *plexapi.Request, sectionID, element string,
	width, height int) error {
	sec, err := l.section(r, sectionID)
	if err != nil {
		return err
	}
	if sec == nil {
		return notFound(w, "404")
	}
	sample, err := l.jellyfin.List(r.Context(), jellyfin.Query{
		ParentID: sec.LibraryID, IncludeItemTypes: defaultType(sec), Limit: 1,
	})
	if err != nil {
		return err
	}
	if len(sample.Items) == 0 {
		return notFound(w, "404")
	}
	kind := "Primary"
	if strings.EqualFold(element, "art") {
		kind = "Backdrop"
	}
	return l.proxy(w, r, sample.Items[0].ID, kind, size(width, height))
}

func (l *Library) sectionArtwork(w http.ResponseWriter, r *plexapi.Request) error {
	width := 600
	if strings.EqualFold(r.Match[2], "art") {
		width = 1280
	}
	return l.sectionImage(w, r, r.Match[1], r.Match[2], width, 0)
}

var (
	metadataImage = regexp.MustCompile(`(?i)/library/metadata/([^/]+)/([^/]+)`)
	sectionImage  = regexp.MustCompile(`(?i)/library/sections/([0-9]+)/(thumb|art)`)
)

// photo is the image transcoder. Only the images of this server are accepted; nothing else is fetched.
func (l *Library) photo(w http.ResponseWriter, r *plexapi.Request) error {
	target := r.Query.Get("url")
	if target == "" {
		return status(w, http.StatusBadRequest, "Missing url parameter")
	}
	if strings.HasPrefix(target, "http://") || strings.HasPrefix(target, "https://") {
		if u, err := url.Parse(target); err == nil {
			target = u.EscapedPath()
		}
	}
	width, _ := strconv.Atoi(r.Query.Get("width"))
	height, _ := strconv.Atoi(r.Query.Get("height"))
	if m := metadataImage.FindStringSubmatch(target); m != nil {
		return l.itemImage(w, r, m[1], m[2], width, height)
	}
	if m := sectionImage.FindStringSubmatch(target); m != nil {
		return l.sectionImage(w, r, m[1], m[2], width, height)
	}
	return notFound(w, "Unsupported photo transcode url")
}
