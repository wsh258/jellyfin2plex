package playback

import (
	"cmp"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
)

// param returns a query parameter of the first of the names which is there at all.
func param(r *plexapi.Request, names ...string) (string, bool) {
	for _, name := range names {
		for _, p := range r.Query {
			if p.Name == name {
				return p.Value, true
			}
		}
	}
	return "", false
}

// parseInt reads a leading whole number as JavaScript's parseInt does; anything else is 0.
func parseInt(value string) int {
	value = strings.TrimSpace(value)
	end := 0
	if end < len(value) && (value[end] == '-' || value[end] == '+') {
		end++
	}
	for end < len(value) && value[end] >= '0' && value[end] <= '9' {
		end++
	}
	n, err := strconv.ParseInt(value[:end], 10, 32)
	if err != nil && n == 0 {
		return 0
	}
	return int(n) // out of range is held at the limit
}

var playPath = regexp.MustCompile(`(?i)/library/metadata/([0-9a-f]{32}|[0-9]+)`)
var bareKey = regexp.MustCompile(`(?i)^(?:[0-9a-f]{32}|[0-9]+)$`)

// ratingKeyOf finds the rating key in a play request's path; "" if there is none.
func ratingKeyOf(raw string) (string, error) {
	decoded, err := server.Decode(raw)
	if err != nil {
		return "", err
	}
	if m := playPath.FindStringSubmatch(decoded); m != nil {
		return m[1], nil
	}
	if bareKey.MatchString(decoded) {
		return decoded, nil
	}
	return "", nil
}

// playItem is what a play request names.
type playItem struct {
	ratingKey string
	item      jellyfin.Item
	source    jellyfin.MediaSource
}

// resolve looks up what a play request names, as the user; false if it names nothing playable.
func (p *Playback) resolve(r *plexapi.Request) (playItem, bool, error) {
	raw, _ := param(r, "path", "key")
	ratingKey, err := ratingKeyOf(raw)
	if err != nil || ratingKey == "" {
		return playItem{}, false, err
	}
	id, ok := p.Store.JellyfinID(ratingKey)
	if !ok {
		return playItem{}, false, nil
	}
	item, err := p.Jellyfin.Item(r.Context(), id)
	if err != nil || len(item.MediaSources) == 0 {
		return playItem{}, false, err
	}
	return playItem{ratingKey, item, item.MediaSources[0]}, true, nil
}

// tracks are those of an item which would be played.
type tracks struct {
	video, audio, subtitle *jellyfin.Stream // subtitle is nil unless one has been chosen
	audioRelativeIndex     int              // among the audio tracks
}

func (p *Playback) tracks(found playItem) tracks {
	streams := found.source.MediaStreams
	if streams == nil {
		streams = found.item.MediaStreams
	}
	selection := p.Store.TrackSelection(found.ratingKey)
	var out tracks
	var audio []*jellyfin.Stream
	for i := range streams {
		switch s := &streams[i]; s.Type {
		case "Video":
			out.video = cmp.Or(out.video, s)
		case "Audio":
			audio = append(audio, s)
		case "Subtitle":
			chosen := selection.SubtitleStreamIndex
			if out.subtitle == nil && chosen != nil && *chosen >= 0 && s.Index == *chosen {
				out.subtitle = s
			}
		}
	}
	find := func(match func(*jellyfin.Stream) bool) int { return slices.IndexFunc(audio, match) }
	i := -1
	if chosen := selection.AudioStreamIndex; chosen != nil {
		i = find(func(s *jellyfin.Stream) bool { return s.Index == *chosen })
	}
	if i < 0 {
		i = find(func(s *jellyfin.Stream) bool { return s.IsDefault })
	}
	if len(audio) > 0 {
		out.audioRelativeIndex = max(0, i)
		out.audio = audio[out.audioRelativeIndex]
	}
	return out
}

// protocolOf is the protocol asked for; HLS unless it is another which is known.
func protocolOf(r *plexapi.Request) string {
	raw, _ := param(r, "protocol")
	switch p := strings.ToLower(raw); p {
	case DASH, HTTP:
		return p
	}
	return HLS
}

// decisionFor applies the rules to an item and the client's request.
func (p *Playback) decisionFor(r *plexapi.Request, found playItem, t tracks, protocol string,
	bitrateNames ...string) Decision {
	var video, audio jellyfin.Stream
	if t.video != nil {
		video = *t.video
	}
	if t.audio != nil {
		audio = *t.audio
	}
	subtitleCodec, external := "", false
	if t.subtitle != nil {
		subtitleCodec, external = library.NormalizeSubtitleCodec(t.subtitle.Codec), t.subtitle.IsExternal
	}
	source := 4000
	if rate := found.source.Bitrate; rate != nil && *rate != 0 {
		source = int(math.Round(float64(*rate) / 1000))
	}
	mode, present := param(r, "subtitles")
	if !present {
		mode = "auto"
	}
	limit, _ := param(r, bitrateNames...)
	directPlay, _ := param(r, "directPlay")
	return Decide(DecisionInput{
		Container: library.NormalizeContainer(cmp.Or(found.source.Container, found.item.Container),
			cmp.Or(found.source.Path, found.item.Path)),
		VideoCodec:                 library.NormalizeVideoCodec(video.Codec),
		AudioCodec:                 library.NormalizeAudioCodec(audio.Codec),
		SelectedSubtitleCodec:      subtitleCodec,
		SelectedSubtitleIsExternal: external,
		DirectPlayRequested:        directPlay != "0",
		Protocol:                   protocol,
		SubtitlesMode:              strings.ToLower(mode),
		MaxVideoBitrateKbps:        parseInt(limit),
		SourceBitrateKbps:          source,
		Platform:                   r.Platform,
		Product:                    r.Product,
		Device:                     r.Device,
		ProfileName:                r.ProfileName,
		PreferASSSidecar:           p.ASSSidecar(),
	})
}

type decisionContainer struct {
	Size                   int                `xml:"size,attr" json:"size"`
	AllowSync              plexapi.Flag       `xml:"allowSync,attr" json:"allowSync"`
	Identifier             string             `xml:"identifier,attr" json:"identifier"`
	LibrarySectionID       int                `xml:"librarySectionID,attr,omitempty" json:"librarySectionID,omitempty"`
	LibrarySectionTitle    string             `xml:"librarySectionTitle,attr,omitempty" json:"librarySectionTitle,omitempty"`
	LibrarySectionUUID     string             `xml:"librarySectionUUID,attr,omitempty" json:"librarySectionUUID,omitempty"`
	ResourceSession        string             `xml:"resourceSession,attr" json:"resourceSession"`
	MDEDecisionCode        int                `xml:"mdeDecisionCode,attr,omitempty" json:"mdeDecisionCode,omitempty"`
	MDEDecisionText        string             `xml:"mdeDecisionText,attr,omitempty" json:"mdeDecisionText,omitempty"`
	DirectPlayDecisionCode int                `xml:"directPlayDecisionCode,attr,omitempty" json:"directPlayDecisionCode,omitempty"`
	DirectPlayDecisionText string             `xml:"directPlayDecisionText,attr,omitempty" json:"directPlayDecisionText,omitempty"`
	GeneralDecisionCode    int                `xml:"generalDecisionCode,attr,omitempty" json:"generalDecisionCode,omitempty"`
	GeneralDecisionText    string             `xml:"generalDecisionText,attr,omitempty" json:"generalDecisionText,omitempty"`
	TranscodeDecisionCode  int                `xml:"transcodeDecisionCode,attr,omitempty" json:"transcodeDecisionCode,omitempty"`
	TranscodeDecisionText  string             `xml:"transcodeDecisionText,attr,omitempty" json:"transcodeDecisionText,omitempty"`
	Metadata               []library.Metadata `xml:"Metadata" json:"Metadata"`
}

// describe marks up an item's first part with what was decided.
func describe(node *library.Metadata, d Decision, client library.ClientKind) {
	if len(node.Media) == 0 || len(node.Media[0].Part) == 0 {
		return
	}
	media := &node.Media[0]
	part := &media.Part[0]
	media.Selected, part.Selected = true, true

	if d.Kind == DirectPlay {
		part.Decision = DirectPlay
		for i := range part.Stream {
			s := &part.Stream[i]
			s.Location = "direct"
			if s.Key != "" {
				s.Location = SubtitleSidecar
			}
		}
		return
	}

	media.Container, media.Protocol = d.TargetContainer, d.TargetProtocol
	media.VideoCodec, media.AudioCodec = d.TargetVideoCodec, d.TargetAudioCodec
	part.Container, part.Protocol, part.Decision = d.TargetContainer, d.TargetProtocol, Transcode
	part.Key, part.File, part.Size = "", "", 0
	if part.Stream == nil {
		part.Stream = []library.Stream{}
	}
	for i := range part.Stream {
		s := &part.Stream[i]
		selected := s.Selected != nil && bool(*s.Selected)
		switch {
		case s.StreamType == 1:
			s.Codec, s.Decision, s.Location = d.TargetVideoCodec, d.VideoDecision, "segments-video"
		case s.StreamType == 2 && selected:
			s.Codec, s.Decision, s.Location = d.TargetAudioCodec, d.AudioDecision, "segments-audio"
		case s.StreamType == 3 && selected:
			switch {
			case d.BurnSubtitles:
				s.Decision, s.Location, s.Burn = SubtitleBurn, SubtitleBurn, true
				s.Key, s.Format = "", ""
			case library.IsImageSubtitle(s.Codec):
				s.Key, s.Format = "", ""
				s.Selected = new(plexapi.Flag(false))
			default:
				s.Decision, s.Location = Copy, SubtitleSidecar
				format := "srt"
				if client == library.Native && s.Codec == "ass" {
					format = "ass"
				}
				s.Key = "/library/streams/" + strconv.Itoa(s.ID) + "?format=" + format
				s.Format = format
			}
		}
	}
}

func (p *Playback) decision(w http.ResponseWriter, r *plexapi.Request) error {
	found, ok, err := p.resolve(r)
	if err != nil {
		return err
	}
	if !ok {
		return fail(w, http.StatusNotFound, "Media item not found")
	}
	section, err := p.Library.SectionFor(r.Context(), found.item)
	if err != nil {
		return err
	}
	t := p.tracks(found)
	protocol := protocolOf(r)
	d := p.decisionFor(r, found, t, protocol, "maxVideoBitrate", "videoBitrate")

	client := library.ClassifyClient(r.Platform, r.Product, r.Device, r.ProfileName)
	node := p.Library.Map(found.item, section,
		library.MapOptions{ExposeSubtitleKeys: client != library.Native, Full: true})

	id := cmp.Or(r.SessionID, r.ClientID+"-"+found.ratingKey)
	choice := Choice{
		ClientID: r.ClientID, RatingKey: found.ratingKey, ItemID: found.item.ID,
		MediaSourceID: cmp.Or(found.source.ID, found.item.ID), Decision: d,
		AudioRelativeIndex: t.audioRelativeIndex, SubtitleProfileFormat: profileSubtitleFormat(r.ProfileExtra),
	}
	if t.audio != nil {
		choice.AudioStreamIndex = new(t.audio.Index)
	}
	if t.subtitle != nil {
		choice.SubtitleStreamIndex = new(t.subtitle.Index)
	}
	p.Sessions.Choose(id, choice)
	describe(&node, d, client)

	body := decisionContainer{
		Size: 1, Identifier: plexapi.LibraryIdentifier,
		ResourceSession: cmp.Or(SanitizeID(id), "s"+strconv.FormatInt(time.Now().UnixMilli(), 10)),
		Metadata:        []library.Metadata{node},
	}
	if section != nil {
		body.LibrarySectionID, body.LibrarySectionTitle, body.LibrarySectionUUID = section.ID, section.Title, section.UUID
	}
	if d.Kind == DirectPlay {
		body.MDEDecisionCode, body.MDEDecisionText = d.GeneralCode, d.GeneralText
	} else {
		body.DirectPlayDecisionCode, body.DirectPlayDecisionText = d.DirectPlayCode, d.DirectPlayText
		body.GeneralDecisionCode, body.GeneralDecisionText = d.GeneralCode, d.GeneralText
		body.TranscodeDecisionCode, body.TranscodeDecisionText = d.TranscodeCode, d.TranscodeText
	}

	p.Log.Info("Playback decision", "ratingKey", found.ratingKey, "title", found.item.Name,
		"client", r.Product+"/"+r.Platform+"/"+r.ProfileName, "protocol", protocol, "kind", d.Kind,
		"videoDecision", d.VideoDecision, "audioDecision", d.AudioDecision, "reasons", d.Reasons,
		"durationMs", library.TicksToMs(cmp.Or(found.source.RunTimeTicks, found.item.RunTimeTicks)))

	// A text track inside the film, which will be asked for beside it.
	if s := t.subtitle; d.Kind == Transcode && !d.BurnSubtitles && s != nil && !s.IsExternal {
		if codec := library.NormalizeSubtitleCodec(s.Codec); !library.IsImageSubtitle(codec) {
			fallback := srt
			if client == library.Web || client == library.Native && codec == ass {
				fallback = ass
			}
			p.warmSubtitle(found.item.ID, choice.MediaSourceID, s.Index,
				cmp.Or(choice.SubtitleProfileFormat, fallback))
		}
	}

	return plexapi.Send(w, r.Request, body)
}
