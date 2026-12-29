package playback

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
)

const (
	// maxSubtitle is what a subtitle from untrusted media may come to.
	maxSubtitle = 32 << 20
	// Jellyfin may take long to take an embedded track out of its film.
	subtitleTimeout = 5 * time.Minute
	// maxWarming bounds the subtitles asked for ahead of time at once.
	maxWarming = 4
)

// The text formats a subtitle can be sent in; "" stands for none chosen.
const (
	srt = "srt"
	vtt = "vtt"
	ass = "ass"
)

func subtitleFormat(raw string) string {
	switch strings.TrimLeft(strings.ToLower(strings.TrimSpace(raw)), ".") {
	case "srt", "subrip":
		return srt
	case "vtt", "webvtt":
		return vtt
	case "ass", "ssa":
		return ass
	}
	return ""
}

var profileDirective = regexp.MustCompile(`(?i)^([a-z0-9_-]+)\(([^)]*)\)$`)

// profileSubtitleFormat is the format a client's profile asks subtitles in; "" if it names none.
func profileSubtitleFormat(profileExtra string) string {
	target := ""
	for part := range strings.SplitSeq(profileExtra, "+") {
		m := profileDirective.FindStringSubmatch(strings.TrimSpace(part))
		if m == nil {
			continue
		}
		switch strings.ToLower(m[1]) {
		case "add-transcode-target", "add-transcode-target-codec", "append-transcode-target-codec":
		default:
			continue
		}
		args, _ := url.ParseQuery(m[2]) // what can be read is used
		value := func(name string) string { return strings.ToLower(strings.TrimSpace(args.Get(name))) }
		if args.Get("type") != "subtitleProfile" {
			continue
		}
		if c := value("context"); c != "" && c != "all" && c != "streaming" {
			continue
		}
		if p := value("protocol"); p != "" && p != "http" {
			continue
		}
		if value("replace") == "true" {
			target = ""
		}
		for _, name := range []string{"subtitleCodec", "container"} {
			for candidate := range strings.SplitSeq(args.Get(name), ",") {
				target = cmp.Or(target, subtitleFormat(candidate))
			}
		}
	}
	return target
}

// negotiateSubtitleFormat takes what the request asks for, then what its profile does, then what the
// profile did when the client asked how to play the item.
func negotiateSubtitleFormat(query, profileExtra, decided string, client library.ClientKind) string {
	fallback := srt
	if client == library.Web {
		fallback = ass
	}
	return cmp.Or(subtitleFormat(query), profileSubtitleFormat(profileExtra), decided, fallback)
}

func subtitleContentType(format string) string {
	switch format {
	case vtt:
		return "text/vtt; charset=utf-8"
	case ass:
		return "text/x-ssa; charset=utf-8"
	}
	return "application/x-subrip; charset=utf-8"
}

// space is what JavaScript counts as space within a line.
const space = `\t\v\f \p{Z}\x{FEFF}`

// Subtitles come from untrusted media. These all run in linear time, as Go's expressions always do.
var (
	lineBreaks   = strings.NewReplacer("\r\n", "\n", "\r", "\n")
	assOverride  = regexp.MustCompile(`\{\\[^{}]*\}`)
	assEscapes   = strings.NewReplacer(`\N`, "\n", `\n`, "\n", `\h`, " ")
	vttRegion    = regexp.MustCompile(`(?mi)^[ \t]*Region:[^\n]*\n?`)
	cueRegion    = regexp.MustCompile(`(?i)[` + space + `]+region:[^` + space + `]+`)
	cueLine      = regexp.MustCompile(`(?i)[` + space + `]+line:[0-9]+%`)
	vttExtraGaps = regexp.MustCompile(`^(WEBVTT[^\n]*)\n{3,}`)
)

// cleanSubtitle removes ASS override tags from SRT and WebVTT, and from WebVTT the region settings which
// Jellyfin writes wrongly. ASS is left as it is.
func cleanSubtitle(raw, format string) string {
	if format == ass {
		return raw
	}
	text := lineBreaks.Replace(strings.TrimPrefix(raw, "\uFEFF"))
	text = assEscapes.Replace(assOverride.ReplaceAllLiteralString(text, ""))
	if format != vtt {
		return text
	}
	text = vttRegion.ReplaceAllLiteralString(text, "")
	// Line by line, without holding a slice of the lines, of which there may be millions.
	var out strings.Builder
	out.Grow(len(text))
	for line := range strings.Lines(text) {
		body, ended := strings.CutSuffix(line, "\n")
		if strings.Contains(body, "-->") {
			body = cueLine.ReplaceAllLiteralString(cueRegion.ReplaceAllLiteralString(body, ""), "")
			body = strings.TrimRightFunc(body, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' })
		}
		out.WriteString(body)
		if ended {
			out.WriteByte('\n')
		}
	}
	// The header is followed by exactly one empty line.
	text = vttExtraGaps.ReplaceAllString(out.String(), "$1\n\n")
	if end := strings.IndexByte(text, '\n'); end >= 0 && strings.HasPrefix(text, "WEBVTT") &&
		!strings.HasPrefix(text[end+1:], "\n") {
		text = text[:end+1] + "\n" + text[end+1:]
	}
	return text
}

// sendSubtitle fetches a subtitle track from Jellyfin and answers with it, cleaned. failure is what the
// client is told if it cannot be fetched.
func (p *Playback) sendSubtitle(w http.ResponseWriter, r *plexapi.Request, itemID, sourceID string, index int,
	format, failure string) error {
	ctx, cancel := context.WithTimeout(r.Context(), subtitleTimeout)
	defer cancel()
	res, err := p.Jellyfin.Subtitle(ctx, itemID, sourceID, index, format)
	var data []byte
	if err == nil {
		defer res.Body.Close()
		if res.StatusCode < 200 || res.StatusCode > 299 {
			return fail(w, res.StatusCode, strconv.Itoa(res.StatusCode))
		}
		data, err = read(res, maxSubtitle)
	}
	switch {
	case errors.Is(err, errTooLarge):
		p.Log.Warn("Refused an oversized subtitle", "limitBytes", maxSubtitle)
		return fail(w, http.StatusBadGateway, "Subtitle too large")
	case err != nil:
		p.Log.Warn(failure, "err", sanitizeURLs(err.Error()))
		return fail(w, http.StatusBadGateway, failure)
	}
	text := strings.TrimPrefix(strings.ToValidUTF8(string(data), "\uFFFD"), "\uFEFF")
	body := []byte(cleanSubtitle(text, format))
	p.Log.Info("Serving subtitle", "pathname", r.Path, "streamIndex", index, "format", format,
		"client", cmp.Or(r.Product, r.Platform), "bytes", len(body))
	return sendBody(w, subtitleContentType(format), "no-store", body)
}

// streamSubtitle serves the subtitle which a stream's key names.
func (p *Playback) streamSubtitle(w http.ResponseWriter, r *plexapi.Request) error {
	ratingKey, index, ok := library.ParseStreamID(r.Match[1])
	if !ok {
		return fail(w, http.StatusNotFound, "Invalid stream ID")
	}
	id, ok := p.Store.JellyfinID(strconv.Itoa(ratingKey))
	if !ok || !p.Jellyfin.CanAccess(r.Context(), id) {
		return fail(w, http.StatusNotFound, "Item not found")
	}
	format := cmp.Or(subtitleFormat(r.Query.Get("format")), srt)
	return p.sendSubtitle(w, r, id, id, index, format, "Subtitle proxy failed")
}

// transcodeSubtitles serves the subtitle chosen for what a client is playing.
func (p *Playback) transcodeSubtitles(w http.ResponseWriter, r *plexapi.Request) error {
	var decided Choice
	have := false
	for _, id := range requested(r) {
		if decided, have = p.Sessions.Chosen(id, "", ""); have {
			break
		}
	}
	// The last decided for this client and item, failing one for the session.
	byItem := func(ratingKey string) {
		if !have && ratingKey != "" {
			decided, have = p.Sessions.Chosen("", r.ClientID, ratingKey)
		}
	}
	path, _ := param(r, "path", "key")
	ratingKey, err := ratingKeyOf(path)
	if err != nil {
		return err
	}
	byItem(cmp.Or(ratingKey, decided.RatingKey))

	var itemID, sourceID string
	var found playItem
	named := false
	if path != "" {
		if found, named, err = p.resolve(r); err != nil {
			return err
		}
	}
	switch {
	case named:
		ratingKey, itemID, sourceID = found.ratingKey, found.item.ID, cmp.Or(found.source.ID, found.item.ID)
	case have:
		ratingKey, itemID, sourceID = decided.RatingKey, decided.ItemID, decided.MediaSourceID
	default:
		return fail(w, http.StatusNotFound, "404")
	}
	byItem(ratingKey)

	format := negotiateSubtitleFormat(r.Query.Get("format"), r.ProfileExtra, decided.SubtitleProfileFormat,
		library.ClassifyClient(r.Platform, r.Product, r.Device, r.ProfileName))
	var index *int
	if _, i, ok := library.ParseStreamID(r.Query.Get("subtitleStreamID")); ok {
		index = &i
	} else {
		index = cmp.Or(p.Store.TrackSelection(ratingKey).SubtitleStreamIndex, decided.SubtitleStreamIndex)
	}
	if index == nil || *index < 0 {
		return fail(w, http.StatusNotFound, "No subtitle stream selected")
	}
	return p.sendSubtitle(w, r, itemID, sourceID, *index, format, "Subtitle transcode proxy failed")
}

// warmSubtitle asks Jellyfin for a subtitle which the client will soon want, as taking it out of the film
// the first time is slow. Nothing is done if enough are being asked for already.
func (p *Playback) warmSubtitle(itemID, sourceID string, index int, format string) {
	select {
	case p.warming <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-p.warming }()
		ctx, cancel := context.WithTimeout(p.ctx, subtitleTimeout)
		defer cancel()
		if res, err := p.Jellyfin.Subtitle(ctx, itemID, sourceID, index, format); err == nil {
			res.Body.Close()
		}
	}()
}
