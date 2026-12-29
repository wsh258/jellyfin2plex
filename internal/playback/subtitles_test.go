package playback

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const (
	lgSRT = "add-limitation(scope=videoCodec&scopeName=h264&type=upperBound&name=video.level&value=51)" +
		"+add-transcode-target(type=subtitleProfile&context=all&protocol=http&container=srt&subtitleCodec=srt)"
	assProfile = "add-transcode-target(type=subtitleProfile&context=streaming&protocol=http&container=ass&subtitleCodec=ass)"
)

func TestSubtitleFormatNegotiation(t *testing.T) {
	for extra, want := range map[string]string{
		lgSRT: srt, assProfile: ass, "": "",
		assProfile + "+add-transcode-target(type=subtitleProfile&context=all&protocol=http&replace=true" +
			"&container=vtt&subtitleCodec=webvtt)": vtt,
		"add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts)":             "",
		"add-transcode-target(type=subtitleProfile&context=all&protocol=hls&container=vtt&subtitleCodec=vtt)": "",
	} {
		if got := profileSubtitleFormat(extra); got != want {
			t.Errorf("%q: %q, want %q", extra, got, want)
		}
	}
	for _, c := range []struct {
		query, extra, decided string
		client                library.ClientKind
		want                  string
	}{
		{client: library.PlayStation, want: srt},
		{extra: assProfile, client: library.PlayStation, want: ass},
		{decided: ass, client: library.PlayStation, want: ass},
		{client: library.Web, want: ass},
		{query: "webvtt", extra: assProfile, client: library.PlayStation, want: vtt},
		{query: "vtt", client: library.Web, want: vtt},
		{query: "subrip", client: library.Web, want: srt},
		{query: "../x", client: library.PlayStation, want: srt},
	} {
		if got := negotiateSubtitleFormat(c.query, c.extra, c.decided, c.client); got != c.want {
			t.Error(c, got)
		}
	}
	for format, want := range map[string]string{
		srt: "application/x-subrip; charset=utf-8", ass: "text/x-ssa; charset=utf-8", vtt: "text/vtt; charset=utf-8",
	} {
		if got := subtitleContentType(format); got != want {
			t.Error(format, got)
		}
	}
}

func TestCleanSubtitle(t *testing.T) {
	sample := `{\fad(1000,0)\pos(960,20)}Café\Nworld`
	for _, c := range []struct{ in, format, want string }{
		{sample, srt, "Café\nworld"},
		{sample, vtt, "Café\nworld"},
		{sample, ass, sample},
		{"\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\nCafé\\Nworld", srt,
			"1\n00:00:01,000 --> 00:00:02,000\nCafé\nworld"},
		{"\uFEFFWEBVTT\r\n\r\n" +
			"Region: id:subtitle width:80% lines:3 regionanchor:50%,100% viewportanchor:50%,90%\r\n\r\n" +
			"00:00:12.179 --> 00:00:13.555 region:subtitle line:90%\r\nOuch, ouch, ouch\r\n\r\n" +
			"00:00:16.433 --> 00:00:17.768 region:subtitle line:90%\r\n{\\pos(960,20)}How could this happen…\r\n", vtt,
			"WEBVTT\n\n00:00:12.179 --> 00:00:13.555\nOuch, ouch, ouch\n\n" +
				"00:00:16.433 --> 00:00:17.768\nHow could this happen…\n"},
		{"00:00:01.000 --> 00:00:02.000  region:a \t line:90%\n{\\an8}Hi", vtt, "00:00:01.000 --> 00:00:02.000\nHi"},
		{"WEBVTT\nX", vtt, "WEBVTT\n\nX"},
		{"WEBVTT - a title\n\n\n\nX", vtt, "WEBVTT - a title\n\nX"},
		{"WEBVTT", vtt, "WEBVTT"},
	} {
		if got := cleanSubtitle(c.in, c.format); got != c.want {
			t.Errorf("%s %q: %q", c.format, c.in, got)
		}
	}
}

func TestHostileSubtitlesAreCleanedInLinearTime(t *testing.T) {
	const size = 1 << 20
	run := strings.Repeat(" ", size)
	const cue = "00:00:01.000 --> 00:00:02.000"
	for i, input := range []string{
		strings.Repeat(`{\`, size/2),
		cue + run + "x",
		cue + run + "region:",
		cue + run + "line:5",
		"WEBVTT" + strings.Repeat("\n", size) + "x",
		strings.Repeat(" \t", size/2),
		strings.Repeat("-->\n", size/4),
		strings.Repeat(" region:a", size/9),
	} {
		for _, format := range []string{srt, vtt} {
			started := time.Now()
			cleanSubtitle(input, format)
			// Generous, for the race detector: a quadratic pattern takes minutes.
			if taken := time.Since(started); taken > 10*time.Second {
				t.Errorf("input %d as %s took %s", i, format, taken)
			}
		}
	}
}

func FuzzCleanSubtitle(f *testing.F) {
	for _, seed := range []string{
		"", "WEBVTT\r\n\r\nRegion: id:a\r\n\r\n1 --> 2 region:a line:9%\r\n{\\an8}a\\Nb\\nc\\hd", `{\{\}}`,
		"WEBVTT\n", "\uFEFF\r\r\n-->", "\xff{\\\xfe}",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		for _, format := range []string{srt, vtt, ass} {
			out := cleanSubtitle(raw, format)
			if format == ass && out != raw {
				t.Error("ASS changed")
			}
			// Only an empty line after the header can be added.
			if len(out) > len(raw)+1 {
				t.Errorf("%s grew %q to %q", format, raw, out)
			}
			if format != ass && (strings.Contains(out, "\r") || utf8.ValidString(raw) && !utf8.ValidString(out)) {
				t.Errorf("%s: %q to %q", format, raw, out)
			}
		}
		profileSubtitleFormat(raw)
	})
}

// subtitleRequests are what was asked of Jellyfin's subtitles.
func (f *fixture) subtitleRequests() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.subtitles...)
}

func TestSubtitleRoutes(t *testing.T) {
	f := newFixture(t)
	key := f.store.RatingKey(mkvID)
	stream := strconv.Itoa(key*1000 + 2)
	play := "/video/:/transcode/universal/subtitles?path=/library/metadata/" + strconv.Itoa(key)
	asked := func(want string) {
		t.Helper()
		all := f.subtitleRequests()
		if len(all) == 0 || all[len(all)-1] != want {
			t.Error(all, "want", want)
		}
	}

	res, body := f.request(t, "GET", "/library/streams/"+stream+"?format=vtt")
	if res.StatusCode != 200 || body != "WEBVTT\n\nHi\n" || res.Header.Get("Content-Type") != "text/vtt; charset=utf-8" ||
		res.Header.Get("Cache-Control") != "no-store" || res.ContentLength != int64(len(body)) {
		t.Error(res.StatusCode, body, res.Header)
	}
	asked("/Videos/" + mkvID + "/" + mkvID + "/Subtitles/2/Stream.vtt")
	f.request(t, "GET", "/library/streams/"+stream+"?format=../../System")
	asked("/Videos/" + mkvID + "/" + mkvID + "/Subtitles/2/Stream.srt")

	for path, status := range map[string]int{
		"/library/streams/5": 404,
		"/library/streams/" + strconv.Itoa(f.store.RatingKey(hiddenID)*1000): 404,
		play:                                     404, // none selected
		"/video/:/transcode/universal/subtitles": 404,
		"/subtitles/:/transcode/universal/start?session=unknown":            404,
		play + "&subtitleStreamID=" + strconv.Itoa(key*1000+9):              404, // Jellyfin's status
		"/video/:/transcode/universal/subtitles?path=%25zz&session=unknown": 400,
	} {
		if res, body := f.request(t, "GET", path); res.StatusCode != status {
			t.Error(path, res.StatusCode, body)
		}
	}

	res, body = f.request(t, "GET", play+"&subtitleStreamID="+stream, "X-Plex-Product", "Plex Web")
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/x-ssa; charset=utf-8" || !strings.Contains(body, "Hi") {
		t.Error(res.StatusCode, body)
	}
	asked("/Videos/" + mkvID + "/src/Subtitles/2/Stream.ass")

	// The choice of track and the profile's format are remembered from the decision, by session and by item.
	f.store.SetTrackSelection(strconv.Itoa(key), store.TrackSelection{SubtitleStreamIndex: new(2)})
	before := len(f.subtitleRequests())
	f.decide(t, mkvID, "Plex Web", "&session=s1&X-Plex-Client-Profile-Extra="+
		strings.NewReplacer("&", "%26", "+", "%2B", "(", "%28", ")", "%29", "=", "%3D").Replace(lgSRT))
	for deadline := time.Now().Add(5 * time.Second); len(f.subtitleRequests()) == before; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the subtitle was not warmed up")
		}
	}
	asked("/Videos/" + mkvID + "/src/Subtitles/2/Stream.srt")
	f.store.SetTrackSelection(strconv.Itoa(key), store.TrackSelection{SubtitleStreamIndex: new(-1)})
	if res, _ := f.request(t, "GET", play, "X-Plex-Product", "Plex Web"); res.StatusCode != 404 {
		t.Error("subtitles turned off", res.StatusCode)
	}
	for _, path := range []string{
		"/video/:/transcode/universal/start?session=s1&subtitleStreamID=" + stream,
		play + "&subtitleStreamID=" + stream,
	} {
		res, _ := f.request(t, "GET", path, "X-Plex-Product", "Plex Web")
		if res.StatusCode != 200 || res.Header.Get("Content-Type") != "application/x-subrip; charset=utf-8" {
			t.Error(path, res.StatusCode, res.Header)
		}
	}
}

func TestOversizedSubtitleIsRefused(t *testing.T) {
	f := newFixture(t)
	key := f.store.RatingKey(mkvID)
	paths := []string{
		"/library/streams/" + strconv.Itoa(key*1000+2) + "?format=srt",
		"/video/:/transcode/universal/subtitles?path=/library/metadata/" + strconv.Itoa(key) +
			"&subtitleStreamID=" + strconv.Itoa(key*1000+2),
	}
	for _, chunked := range []bool{false, true} {
		f.chunked.Store(chunked)
		f.subtitleBytes.Store(maxSubtitle + 1)
		for _, path := range paths {
			res, body := f.request(t, "GET", path)
			if res.StatusCode != http.StatusBadGateway || body != "Subtitle too large" {
				t.Error(path, res.StatusCode, len(body))
			}
		}
	}
	f.subtitleBytes.Store(2 << 20)
	for _, path := range paths {
		if res, body := f.request(t, "GET", path); res.StatusCode != 200 || len(body) != 2<<20 {
			t.Error(path, res.StatusCode, len(body))
		}
	}
}
