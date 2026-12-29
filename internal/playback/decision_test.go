package playback

import "testing"

func TestDecide(t *testing.T) {
	ps4App := DecisionInput{Platform: "PlayStation", Product: "Plex for PlayStation", Device: "PS5",
		ProfileName: "PlayStation 4 App"}
	ps5 := DecisionInput{Platform: "PlayStation", Product: "Plex for PlayStation 5", Device: "PS5",
		ProfileName: "Generic"}
	android := DecisionInput{Platform: "Android", Product: "Plex for Android (Mobile)", Device: "Android",
		ProfileName: "Generic"}
	infuse := DecisionInput{Platform: "tvOS", Product: "Infuse", Device: "Apple TV"}
	web := DecisionInput{Platform: "Chrome", Product: "Plex Web"}

	// on is a request for a file, direct play allowed unless change says otherwise.
	on := func(client DecisionInput, container, video, audio, protocol string,
		change ...func(*DecisionInput)) DecisionInput {
		client.Container, client.VideoCodec, client.AudioCodec = container, video, audio
		client.Protocol, client.DirectPlayRequested, client.SubtitlesMode = protocol, true, "auto"
		for _, c := range change {
			c(&client)
		}
		return client
	}
	sub := func(codec string) func(*DecisionInput) {
		return func(in *DecisionInput) { in.SelectedSubtitleCodec = codec }
	}
	noDirect := func(in *DecisionInput) { in.DirectPlayRequested = false }
	mode := func(m string) func(*DecisionInput) { return func(in *DecisionInput) { in.SubtitlesMode = m } }
	bitrate := func(source, limit int) func(*DecisionInput) {
		return func(in *DecisionInput) { in.SourceBitrateKbps, in.MaxVideoBitrateKbps = source, limit }
	}

	// What is wanted: kind, video, audio, subtitle, container, video codec, audio codec, protocol.
	type want [8]string
	direct := func(container, video, audio, subtitle string) want {
		return want{DirectPlay, DirectPlay, DirectPlay, subtitle, container, video, audio, HTTP}
	}
	converted := func(video, audio, subtitle, container, videoCodec, audioCodec, protocol string) want {
		return want{Transcode, video, audio, subtitle, container, videoCodec, audioCodec, protocol}
	}

	for _, c := range []struct {
		name   string
		in     DecisionInput
		want   want
		reason string // the first, if playing directly is refused
	}{
		{"PS5 MP4 plays directly", on(ps4App, "mp4", "h264", "aac", DASH),
			direct("mp4", "h264", "aac", SubtitleNone), ""},
		{"PS5 MKV is remuxed to DASH", on(ps4App, "mkv", "hevc", "aac", DASH),
			converted(Copy, Copy, SubtitleNone, "mp4", "hevc", "aac", DASH),
			"PlayStation client prefers mp4 for direct play (got mkv)."},
		{"PS5 burns PGS into an MP4", on(ps4App, "mp4", "h264", "aac", HLS, sub("pgs")),
			converted(Transcode, Copy, SubtitleBurn, "mpegts", "h264", "aac", HLS),
			"Image subtitle (pgs) requires burn-in on playstation."},
		{"Infuse plays MKV directly", on(infuse, "mkv", "hevc", "truehd", HLS),
			direct("mkv", "hevc", "truehd", SubtitleNone), ""},
		{"rmvb", on(android, "rmvb", "rv40", "cook", HLS),
			converted(Transcode, Transcode, SubtitleNone, "mpegts", "h264", "aac", HLS),
			"Container rmvb not direct-playable."},
		{"legacy codecs in MKV", on(android, "mkv", "rv40", "cook", HLS),
			converted(Transcode, Transcode, SubtitleNone, "mpegts", "h264", "aac", HLS),
			"Legacy video codec rv40 not direct-playable."},
		{"DTS does not go into HLS", on(android, "mkv", "h264", "dca", HLS, noDirect),
			converted(Copy, Transcode, SubtitleNone, "mpegts", "h264", "aac", HLS), "Direct play is disabled by client."},
		{"FLAC does not go into HLS", on(android, "mkv", "h264", "flac", HLS, noDirect),
			converted(Copy, Transcode, SubtitleNone, "mpegts", "h264", "aac", HLS), "Direct play is disabled by client."},
		{"AC3 goes into HLS", on(android, "mkv", "h264", "ac3", HLS, noDirect),
			converted(Copy, Copy, SubtitleNone, "mpegts", "h264", "ac3", HLS), "Direct play is disabled by client."},
		{"AAC goes into HLS", on(android, "mkv", "h264", "aac", HLS, noDirect),
			converted(Copy, Copy, SubtitleNone, "mpegts", "h264", "aac", HLS), "Direct play is disabled by client."},
		{"DTS goes into a native DASH stream", on(android, "mkv", "h264", "dca", DASH, noDirect),
			converted(Copy, Copy, SubtitleNone, "mp4", "h264", "dca", DASH), "Direct play is disabled by client."},
		{"native over HTTP", on(android, "mkv", "h264", "opus", HTTP, noDirect),
			converted(Copy, Copy, SubtitleNone, "mkv", "h264", "opus", HTTP), "Direct play is disabled by client."},
		{"PS5 DASH takes no opus", on(ps5, "mkv", "h264", "opus", DASH),
			converted(Copy, Transcode, SubtitleNone, "mp4", "h264", "aac", DASH),
			"PlayStation client prefers mp4 for direct play (got mkv)."},
		{"PS5 burns PGS in", on(ps5, "mkv", "hevc", "ac3", DASH, sub("pgs"), noDirect),
			converted(Transcode, Copy, SubtitleBurn, "mp4", "h264", "ac3", DASH), "Direct play is disabled by client."},
		{"ASS sidecar preferred", on(ps5, "mkv", "hevc", "opus", DASH, sub("ass"), noDirect,
			func(in *DecisionInput) { in.PreferASSSidecar = true }),
			converted(Copy, Transcode, SubtitleSidecar, "mp4", "hevc", "aac", DASH), "Direct play is disabled by client."},
		{"ASS burnt in otherwise", on(ps5, "mp4", "h264", "aac", DASH, sub("ass")),
			converted(Transcode, Copy, SubtitleBurn, "mp4", "h264", "aac", DASH),
			"ASS subtitle (ass) requires burn-in on playstation to preserve styling and fonts."},
		{"ASS sidecar asked for", on(web, "mp4", "h264", "aac", HLS, sub("ssa"), mode("sidecar")),
			direct("mp4", "h264", "aac", Copy), ""},
		{"ASS left to a native app", on(infuse, "mkv", "h264", "aac", HLS, sub("ass"),
			func(in *DecisionInput) { in.SelectedSubtitleIsExternal = true }),
			direct("mkv", "h264", "aac", SubtitleSidecar), ""},
		{"burn asked for", on(infuse, "mkv", "h264", "aac", HLS, sub("srt"), mode("burn")),
			converted(Transcode, Copy, SubtitleBurn, "mpegts", "h264", "aac", HLS), "Selected subtitle requires burn-in."},
		{"image subtitle left to a native app", on(infuse, "mkv", "h264", "aac", HLS, sub("pgs")),
			direct("mkv", "h264", "aac", Copy), ""},
		{"web takes only h264", on(web, "mp4", "hevc", "ac3", HLS),
			converted(Transcode, Transcode, SubtitleNone, "mpegts", "h264", "aac", HLS),
			"Web client requires h264 for direct play (got hevc)."},
		{"web plays opus", on(web, "MP4", "H264", "Opus", HLS), direct("mp4", "h264", "opus", SubtitleNone), ""},
		{"web HLS takes only AAC", on(web, "mkv", "h264", "mp3", HLS),
			converted(Copy, Transcode, SubtitleNone, "mpegts", "h264", "aac", HLS),
			"Web client requires mp4 container for direct play (got mkv)."},
		{"web DASH takes opus", on(web, "mkv", "h264", "opus", DASH),
			converted(Copy, Copy, SubtitleNone, "mp4", "h264", "opus", DASH),
			"Web client requires mp4 container for direct play (got mkv)."},
		{"within the bitrate margin", on(ps5, "mp4", "h264", "aac", HLS, bitrate(1150, 1000)),
			direct("mp4", "h264", "aac", SubtitleNone), ""},
		{"over the bitrate limit", on(ps5, "mp4", "h264", "aac", HLS, bitrate(1151, 1000)),
			converted(Transcode, Copy, SubtitleNone, "mpegts", "h264", "aac", HLS),
			"Source bitrate 1151 kbps exceeds limit 1000 kbps."},
	} {
		d := Decide(c.in)
		got := want{d.Kind, d.VideoDecision, d.AudioDecision, d.SubtitleDecision, d.TargetContainer,
			d.TargetVideoCodec, d.TargetAudioCodec, d.TargetProtocol}
		if got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
		if d.BurnSubtitles != (c.want[3] == SubtitleBurn) || d.DirectPlayText != c.reason {
			t.Errorf("%s: burn %v, reasons %q", c.name, d.BurnSubtitles, d.Reasons)
		}
		code := 1000
		if c.want[0] == Transcode {
			code = 1001
		}
		if d.GeneralCode != code {
			t.Errorf("%s: code %d", c.name, d.GeneralCode)
		}
	}
}

func TestDirectContentType(t *testing.T) {
	for _, c := range []struct{ upstream, fallback, want string }{
		{"application/x-www-form-urlencoded; charset=utf-8", "video/mp4", "video/mp4"},
		{"text/html", "video/x-matroska", "video/x-matroska"},
		{"video/mp4", "application/octet-stream", "video/mp4"},
		{"audio/mp4", "video/mp4", "audio/mp4"},
		{"", "video/mp4", "video/mp4"},
	} {
		if got := directContentType(c.upstream, c.fallback); got != c.want {
			t.Errorf("%q: %q", c.upstream, got)
		}
	}
}

func TestRatingKeyOf(t *testing.T) {
	hex := "0123456789abcdef0123456789abcdef"
	for raw, want := range map[string]string{
		"/library/metadata/10001": "10001", "%2Flibrary%2Fmetadata%2F10001": "10001", "10001": "10001",
		"/library/metadata/" + hex: hex, hex: hex, "": "", "/library/sections/1": "", "x10001": "",
	} {
		if got, err := ratingKeyOf(raw); got != want || err != nil {
			t.Errorf("%q: %q %v", raw, got, err)
		}
	}
	if _, err := ratingKeyOf("%zz"); err == nil {
		t.Error("malformed encoding accepted")
	}
}

func TestParseInt(t *testing.T) {
	for raw, want := range map[string]int{
		"": 0, "x": 0, "-": 0, "8000": 8000, " 20kbps": 20, "1.5": 1, "-5": -5,
		"99999999999999999999": 1<<31 - 1,
	} {
		if got := parseInt(raw); got != want {
			t.Errorf("%q: %d", raw, got)
		}
	}
}

func TestSanitizeURLs(t *testing.T) {
	got := sanitizeURLs("Get http://u:p@jf:8096/Videos/1/stream?api_key=SECRET: refused")
	if got != "Get http://jf:8096: refused" {
		t.Errorf("%q", got)
	}
}
