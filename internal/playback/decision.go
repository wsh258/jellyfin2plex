// Package playback decides how an item is to be played to a client, and serves it.
package playback

import (
	"fmt"
	"slices"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/library"
)

// Protocol names the way a stream is delivered.
const (
	HTTP = "http"
	HLS  = "hls"
	DASH = "dash"
)

// What is done with a track, and with the item as a whole.
const (
	DirectPlay = "directplay"
	Copy       = "copy"
	Transcode  = "transcode"
)

// What is done with the selected subtitle; it may also be Copy.
const (
	SubtitleNone    = "none"
	SubtitleSidecar = "sidecar"
	SubtitleBurn    = "burn"
)

// DecisionInput is what a decision goes by.
type DecisionInput struct {
	Container, VideoCodec, AudioCodec string
	SelectedSubtitleCodec             string // "" if none is selected
	SelectedSubtitleIsExternal        bool
	DirectPlayRequested               bool
	Protocol                          string // HTTP, HLS or DASH
	SubtitlesMode                     string // auto, burn, sidecar, none or embedded
	MaxVideoBitrateKbps               int    // 0 is no limit
	SourceBitrateKbps                 int    // 0 is unknown

	Platform, Product, Device, ProfileName string
	PreferASSSidecar                       bool
}

// Decision is how an item is to be played.
type Decision struct {
	Kind             string // DirectPlay or Transcode
	VideoDecision    string // DirectPlay, Copy or Transcode
	AudioDecision    string
	SubtitleDecision string
	TargetContainer  string
	TargetVideoCodec string
	TargetAudioCodec string
	TargetProtocol   string
	GeneralCode      int
	GeneralText      string
	DirectPlayCode   int // 0, and no text, when playing directly
	DirectPlayText   string
	TranscodeCode    int
	TranscodeText    string
	BurnSubtitles    bool
	Reasons          []string
}

// Decide applies the rules for the kind of client.
func Decide(in DecisionInput) Decision {
	client := library.ClassifyClient(in.Platform, in.Product, in.Device, in.ProfileName)
	var reasons []string
	because := func(format string, args ...any) { reasons = append(reasons, fmt.Sprintf(format, args...)) }

	container := strings.ToLower(in.Container)
	video := strings.ToLower(in.VideoCodec)
	audio := strings.ToLower(in.AudioCodec)
	sub := strings.ToLower(in.SelectedSubtitleCodec)
	is := func(value string, any ...string) bool { return slices.Contains(any, value) }

	direct := in.DirectPlayRequested
	if !direct {
		because("Direct play is disabled by client.")
	}

	burn := false
	switch {
	case sub != "" && in.SubtitlesMode == "burn":
		burn = true
		because("Selected subtitle requires burn-in.")
	case sub != "" && library.IsImageSubtitle(sub) && client != library.Native:
		burn = true
		because("Image subtitle (%s) requires burn-in on %s.", sub, client)
	case is(sub, "ass", "ssa") && client != library.Native && !in.PreferASSSidecar &&
		in.SubtitlesMode != "sidecar" && in.SubtitlesMode != "none":
		burn = true
		because("ASS subtitle (%s) requires burn-in on %s to preserve styling and fonts.", sub, client)
	}
	if burn {
		direct = false
	}

	exceeded := in.MaxVideoBitrateKbps != 0 && in.SourceBitrateKbps != 0 &&
		float64(in.SourceBitrateKbps) > float64(in.MaxVideoBitrateKbps)*1.15
	if exceeded {
		direct = false
		because("Source bitrate %d kbps exceeds limit %d kbps.", in.SourceBitrateKbps, in.MaxVideoBitrateKbps)
	}

	if direct {
		refuse := func(format string, args ...any) {
			direct = false
			because(format, args...)
		}
		switch client {
		case library.PlayStation:
			if container != "mp4" {
				refuse("PlayStation client prefers mp4 for direct play (got %s).", container)
			}
			if !is(video, "h264", "hevc") {
				refuse("Video codec %s not direct-playable on PlayStation.", video)
			}
			if !is(audio, "aac", "ac3", "eac3", "mp3") {
				refuse("Audio codec %s not direct-playable on PlayStation.", audio)
			}
		case library.Web:
			if container != "mp4" {
				refuse("Web client requires mp4 container for direct play (got %s).", container)
			}
			if video != "h264" {
				refuse("Web client requires h264 for direct play (got %s).", video)
			}
			if !is(audio, "aac", "mp3", "opus") {
				refuse("Web client cannot direct play audio codec %s.", audio)
			}
		default: // native apps: Infuse, Apple TV, Android TV, desktop, Kodi
			if !is(container, "mp4", "mkv", "mpegts", "webm", "avi") {
				refuse("Container %s not direct-playable.", container)
			}
			if is(video, "rv40", "rv30", "rv20", "rv10", "wmv1", "wmv2", "wmv3", "vc1") {
				refuse("Legacy video codec %s not direct-playable.", video)
			}
			if is(audio, "cook", "sipr", "ra_144", "ra_288", "atrac3") {
				refuse("Legacy audio codec %s not direct-playable.", audio)
			}
		}
	}

	if direct {
		subtitle := SubtitleNone
		if sub != "" {
			subtitle = Copy
			if in.SelectedSubtitleIsExternal {
				subtitle = SubtitleSidecar
			}
		}
		return Decision{
			Kind: DirectPlay, VideoDecision: DirectPlay, AudioDecision: DirectPlay, SubtitleDecision: subtitle,
			TargetContainer: container, TargetVideoCodec: video, TargetAudioCodec: audio, TargetProtocol: HTTP,
			GeneralCode: 1000, GeneralText: "Direct play OK.",
		}
	}

	// Copy or transcode each track for the remux or transcode session.
	copyVideo := !burn && !exceeded && (video == "h264" || (video == "hevc" && client != library.Web))

	protocol := HLS
	if in.Protocol == DASH || in.Protocol == HTTP {
		protocol = in.Protocol
	}
	var copyAudio bool
	switch {
	case protocol == HLS && client == library.Web:
		copyAudio = audio == "aac"
	case protocol == HLS:
		copyAudio = is(audio, "aac", "ac3", "eac3", "mp3")
	case client == library.Web:
		copyAudio = is(audio, "aac", "opus")
	case client == library.PlayStation:
		copyAudio = is(audio, "aac", "ac3", "eac3")
	default:
		copyAudio = is(audio, "aac", "ac3", "eac3", "dca", "flac", "opus")
	}

	d := Decision{
		Kind: Transcode, VideoDecision: Transcode, AudioDecision: Transcode, SubtitleDecision: SubtitleNone,
		TargetContainer: "mpegts", TargetVideoCodec: "h264", TargetAudioCodec: "aac", TargetProtocol: protocol,
		GeneralCode: 1001, GeneralText: "Direct play not available; Conversion OK.",
		DirectPlayCode: 3000, DirectPlayText: "App cannot direct play this item.",
		TranscodeCode: 1001, TranscodeText: "Direct play not available; Conversion OK.",
		BurnSubtitles: burn, Reasons: reasons,
	}
	switch protocol {
	case DASH:
		d.TargetContainer = "mp4"
	case HTTP:
		d.TargetContainer = "mkv"
	}
	if copyVideo {
		d.VideoDecision, d.TargetVideoCodec = Copy, video
	}
	if copyAudio {
		d.AudioDecision, d.TargetAudioCodec = Copy, audio
	}
	switch {
	case burn:
		d.SubtitleDecision = SubtitleBurn
	case sub != "" && !library.IsImageSubtitle(sub):
		d.SubtitleDecision = SubtitleSidecar
	}
	if len(reasons) > 0 {
		d.DirectPlayText = reasons[0]
	}
	return d
}
