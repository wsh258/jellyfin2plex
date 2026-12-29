package playback

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

var (
	codecsRe     = regexp.MustCompile(`(?i)CODECS="([^"]+)"`)
	videoCodecRe = regexp.MustCompile(`(?i)^(?:avc1|avc3|hvc1|hev1|vp09|av01)`)
	audioCodecRe = regexp.MustCompile(`(?i)^(?:mp4a|ac-3|ec-3|opus|flac|mp3)`)
	mapURIRe     = regexp.MustCompile(`(?i)URI="([^"]+)"`)
	leadingFloat = regexp.MustCompile(`^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`)
)

// masterCodecs returns the video and audio codec strings of a master playlist; "" for one it lacks.
func masterCodecs(master string) (video, audio string) {
	m := codecsRe.FindStringSubmatch(master)
	if m == nil {
		return "", ""
	}
	for part := range strings.SplitSeq(m[1], ",") {
		switch part = strings.TrimSpace(part); {
		case videoCodecRe.MatchString(part):
			video = part
		case audioCodecRe.MatchString(part):
			audio = part
		}
	}
	return video, audio
}

// assetRef is where a segment is, below the item's path at Jellyfin.
type assetRef struct{ path, query string }

type segment struct {
	assetRef
	seconds float64
}

// refTo reads a playlist's URI. Only a relative one is followed, as the API key goes with the request.
func refTo(uri string) (assetRef, error) {
	if strings.Contains(uri, "://") || strings.HasPrefix(uri, "//") {
		return assetRef{}, errors.New("playlist refers to another server")
	}
	path, query, _ := strings.Cut(strings.TrimLeft(uri, "/"), "?")
	return assetRef{path, query}, nil
}

// parsePlaylist reads Jellyfin's media playlist. init.path is "" if it names no init segment.
func parsePlaylist(playlist string) (init assetRef, segments []segment, err error) {
	pending := 0.0
	for line := range strings.SplitSeq(playlist, "\n") {
		switch line = strings.TrimSpace(line); {
		case line == "":
		case strings.HasPrefix(line, "#EXT-X-MAP:"):
			if m := mapURIRe.FindStringSubmatch(line); m != nil {
				if init, err = refTo(m[1]); err != nil {
					return init, nil, err
				}
			}
		case strings.HasPrefix(line, "#EXTINF:"):
			value, _, _ := strings.Cut(line[len("#EXTINF:"):], ",")
			pending, _ = strconv.ParseFloat(leadingFloat.FindString(strings.TrimSpace(value)), 64)
			if !(pending > 0 && pending < 86400) {
				pending = 0
			}
		case strings.HasPrefix(line, "#"):
		case pending > 0 || strings.Contains(line, ".mp4"):
			ref, err := refTo(line)
			if err != nil {
				return init, nil, err
			}
			if pending == 0 {
				pending = 6
			}
			segments = append(segments, segment{ref, pending})
			pending = 0
		}
	}
	return init, segments, nil
}

func isoDuration(ms int64) string {
	total := max(1, float64(ms)/1000)
	return fmt.Sprintf("PT%dH%dM%.3fS", int(total/3600), int(math.Mod(total, 3600)/60), math.Mod(total, 60))
}

type manifest struct {
	sessionID                      string
	durationMs                     int64
	segments                       []segment
	width, height                  int
	videoCodec, audioCodec         string
	hasAudio                       bool
	audioChannels, audioSampleRate int
	videoBitrate, audioBitrate     int
}

const timescale = 1_000_000

var xmlEscape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")

// mpd is the DASH manifest of a static stream whose segment lengths are known.
func (m manifest) mpd() []byte {
	ticks := make([]int64, len(m.segments))
	longest := 3.0
	for i, s := range m.segments {
		ticks[i] = max(1, int64(math.Round(s.seconds*timescale)))
		longest = max(longest, s.seconds)
	}

	// Runs of the same length are written once, with a repeat count.
	var elements []string
	for i := 0; i < len(ticks); {
		repeat := 0
		for i+repeat+1 < len(ticks) && ticks[i+repeat+1] == ticks[i] {
			repeat++
		}
		element := fmt.Sprintf(`d="%d"`, ticks[i])
		if i == 0 {
			element = `t="0" ` + element
		}
		if repeat > 0 {
			element += fmt.Sprintf(` r="%d"`, repeat)
		}
		elements = append(elements, "<S "+element+" />")
		i += repeat + 1
	}
	timeline := "<SegmentTimeline>\n\t\t\t\t\t" + strings.Join(elements, "\n\t\t\t\t\t") + "\n\t\t\t\t</SegmentTimeline>"
	duration := isoDuration(m.durationMs)
	template := fmt.Sprintf(`<SegmentTemplate timescale="%[1]d" initialization="session/%[2]s/$RepresentationID$/header" `+
		`media="session/%[2]s/$RepresentationID$/$Number$.m4s" startNumber="0">`+"\n\t\t\t\t%[3]s\n\t\t\t</SegmentTemplate>",
		timescale, m.sessionID, timeline)

	audio := ""
	if m.hasAudio {
		audio = fmt.Sprintf("\n\t\t"+`<AdaptationSet id="1" contentType="audio" segmentAlignment="true">`+
			"\n\t\t\t%s\n\t\t\t"+
			`<Representation id="1" mimeType="audio/mp4" codecs="%s" bandwidth="%d" audioSamplingRate="%d">`+
			"\n\t\t\t\t"+`<AudioChannelConfiguration `+
			`schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="%d" />`+
			"\n\t\t\t</Representation>\n\t\t</AdaptationSet>",
			template, xmlEscape.Replace(m.audioCodec), m.audioBitrate, m.audioSampleRate, m.audioChannels)
	}

	return fmt.Appendf(nil, `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="%[1]s"
	maxSegmentDuration="PT%[2]dS"
	minBufferTime="PT4S">
	<Period start="PT0S" id="0" duration="%[1]s">
		<AdaptationSet id="0" contentType="video" segmentAlignment="true">
			%[3]s
			<Representation id="0" mimeType="video/mp4" codecs="%[4]s" bandwidth="%[5]d" width="%[6]d" height="%[7]d" />
		</AdaptationSet>%[8]s
	</Period>
</MPD>
`, duration, int(math.Ceil(longest))+2, template, xmlEscape.Replace(m.videoCodec), m.videoBitrate, m.width,
		m.height, audio)
}
