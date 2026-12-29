package playback

import (
	"bytes"
	"context"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const sessionBase = "/video/:/transcode/universal/session/"

func TestPlaylistParsing(t *testing.T) {
	video, audio := masterCodecs("#EXTM3U\n#EXT-X-STREAM-INF:CODECS=\"avc1.424029,mp4a.40.2\"\nmain.m3u8")
	if video != "avc1.424029" || audio != "mp4a.40.2" {
		t.Error(video, audio)
	}
	init, segments, err := parsePlaylist("#EXTM3U\n#EXT-X-MAP:URI=\"hls1/main/-1.mp4?runtimeTicks=0\"\n" +
		"#EXTINF:3.0,\nhls1/main/0.mp4\n#EXTINF:3.0,\nhls1/main/1.mp4\n#EXTINF:2.5,\nhls1/main/2.mp4")
	if err != nil || init != (assetRef{"hls1/main/-1.mp4", "runtimeTicks=0"}) || len(segments) != 3 ||
		segments[2] != (segment{assetRef{"hls1/main/2.mp4", ""}, 2.5}) {
		t.Error(init, segments, err)
	}
	// The API key is sent to no other server.
	for _, playlist := range []string{`#EXT-X-MAP:URI="http://elsewhere/init.mp4"`, "#EXTINF:3,\n//elsewhere/0.mp4"} {
		if _, _, err := parsePlaylist(playlist); err == nil {
			t.Error(playlist)
		}
	}
}

// The expected text is what the TypeScript builds from the same values.
func TestManifest(t *testing.T) {
	got := string(manifest{
		sessionID: "s1", durationMs: 3_608_500, segments: []segment{{seconds: 3}, {seconds: 3}, {seconds: 2.5}},
		width: 1920, height: 1080, videoCodec: "avc1.424029", audioCodec: "mp4a.40.2", hasAudio: true,
		audioChannels: 2, audioSampleRate: 48000, videoBitrate: 8_000_000, audioBitrate: 256_000,
	}.mpd())
	timeline := `<SegmentTemplate timescale="1000000" initialization="session/s1/$RepresentationID$/header" media="session/s1/$RepresentationID$/$Number$.m4s" startNumber="0">
				<SegmentTimeline>
					<S t="0" d="3000000" r="1" />
					<S d="2500000" />
				</SegmentTimeline>
			</SegmentTemplate>`
	want := `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="PT1H0M8.500S"
	maxSegmentDuration="PT5S"
	minBufferTime="PT4S">
	<Period start="PT0S" id="0" duration="PT1H0M8.500S">
		<AdaptationSet id="0" contentType="video" segmentAlignment="true">
			` + timeline + `
			<Representation id="0" mimeType="video/mp4" codecs="avc1.424029" bandwidth="8000000" width="1920" height="1080" />
		</AdaptationSet>
		<AdaptationSet id="1" contentType="audio" segmentAlignment="true">
			` + timeline + `
			<Representation id="1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="256000" audioSamplingRate="48000">
				<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2" />
			</Representation>
		</AdaptationSet>
	</Period>
</MPD>
`
	if got != want {
		t.Error(got)
	}
}

func TestPlaylistRewrite(t *testing.T) {
	p := &Playback{}
	out := p.rewritePlaylist(strings.Join([]string{
		"#EXTM3U",
		`#EXT-X-MAP:URI="hls1/main/-1.mp4?MediaSourceId=abc&api_key=SECRET123&runtimeTicks=0"`,
		"#EXTINF:6.000000,",
		"hls1/main/0.mp4?MediaSourceId=abc&api_key=SECRET123&runtimeTicks=0",
		"main.m3u8?MediaSourceId=abc&ApiKey=SECRET123",
		"../x/./y.ts?a=b+c%20d~*",
	}, "\r\n"), "tok", "item", "")
	out = regexp.MustCompile(`j2pSig=[\w-]{43}`).ReplaceAllString(out, "SIG")
	base := sessionBase + "tok/"
	want := strings.Join([]string{
		"#EXTM3U",
		`#EXT-X-MAP:URI="` + base + `hls1/main/-1.mp4?MediaSourceId=abc&runtimeTicks=0&SIG"`,
		"#EXTINF:6.000000,",
		base + "hls1/main/0.mp4?MediaSourceId=abc&runtimeTicks=0&SIG",
		base + "main.m3u8?MediaSourceId=abc&SIG",
		base + "x/y.ts?a=b+c+d%7E*&SIG",
	}, "\n")
	if out != want {
		t.Error(out)
	}
	sub := p.rewritePlaylist("stream.vtt", "tok", "item", "src/Subtitles/2/")
	if !strings.HasPrefix(sub, base+"src/Subtitles/2/stream.vtt?j2pSig=") {
		t.Error(sub)
	}
}

var playlistURL = regexp.MustCompile(sessionBase + `[^"\n]+`)

func (f *fixture) start(t *testing.T, manifest, id, query string) (int, string) {
	t.Helper()
	path := url.QueryEscape("/library/metadata/" + strconv.Itoa(f.store.RatingKey(id)))
	res, body := f.request(t, "GET", "/video/:/transcode/universal/"+manifest+"?path="+path+query,
		"X-Plex-Session-Identifier", "client-session")
	return res.StatusCode, body
}

// get follows a handed-out URL, which needs no token.
func (f *fixture) get(t *testing.T, path string) (int, string) {
	t.Helper()
	res, body := f.request(t, "GET", path, "X-Plex-Token", "")
	return res.StatusCode, body
}

func (f *fixture) playlist(t *testing.T, path string) []string {
	t.Helper()
	status, body := f.get(t, path)
	if status != 200 || strings.Contains(body, "SECRET") {
		t.Fatal(status, path, body)
	}
	return playlistURL.FindAllString(body, -1)
}

// hlsPlayback starts an HLS session and returns the URLs of its master playlist: subtitles, video, tiles.
func (f *fixture) hlsPlayback(t *testing.T, query string) []string {
	t.Helper()
	status, master := f.start(t, "start.m3u8", mkvID, query)
	urls := playlistURL.FindAllString(master, -1)
	if status != 200 || len(urls) != 3 || strings.Contains(master, "SECRET") || strings.Contains(master, "client-session") {
		t.Fatal(status, master)
	}
	return urls
}

func TestHLSFollowsTheHandedOutURLs(t *testing.T) {
	f := newFixture(t)
	urls := f.hlsPlayback(t, "")
	subtitles, main, tiles := urls[0], urls[1], urls[2]
	if status, _ := f.get(t, tiles); status != 200 {
		t.Error(status)
	}
	for _, u := range f.playlist(t, main) {
		// A native player may add its own parameters; they are not passed on to Jellyfin.
		for _, u := range []string{u, u + "&X-Plex-Client-Identifier=abc", u + "&static=true"} {
			if status, _ := f.get(t, u); status != 200 {
				t.Error(status, u)
			}
		}
		res, body := f.request(t, "HEAD", u, "X-Plex-Token", "")
		if res.StatusCode != 200 || body != "" || res.ContentLength <= 0 {
			t.Error(res.StatusCode, res.ContentLength)
		}
	}
	upstream, _ := f.asked()
	if last := upstream[len(upstream)-1]; last != "/videos/"+mkvID+"/hls1/main/1.mp4?MediaSourceId=src&runtimeTicks=0" {
		t.Error(last)
	}
	if all := strings.Join(upstream, "\n"); strings.Contains(all, "j2pSig") || strings.Contains(all, "X-Plex") ||
		strings.Contains(all, "static") || strings.Contains(all, "SECRET") {
		t.Error(all)
	}
	vtt := f.playlist(t, subtitles)
	if len(vtt) != 1 || !strings.Contains(vtt[0], "/src/Subtitles/2/stream.vtt?") {
		t.Fatal(vtt)
	}
	if status, _ := f.get(t, vtt[0]); status != 200 {
		t.Error(status)
	}
	if list := f.play.Sessions.List(); len(list) != 1 || list[0].Mode != HLS || f.play.Transcodes() != 1 {
		t.Error(list)
	}
}

func TestHLSParameters(t *testing.T) {
	f := newFixture(t)
	asked := func(query string) url.Values {
		f.hlsPlayback(t, query)
		upstream, _ := f.asked()
		u, err := url.Parse(upstream[len(upstream)-1])
		if err != nil {
			t.Fatal(err)
		}
		return u.Query()
	}
	got := asked("&offset=7")
	want := url.Values{"MediaSourceId": {"src"}, "DeviceId": {"j2p-c"}, "PlaySessionId": {"j2p-client-session"},
		"VideoCodec": {"h264,hevc"}, "AudioCodec": {"aac,ac3,eac3"}, "SegmentContainer": {"mp4"}, "MinSegments": {"1"},
		"BreakOnNonKeyFrames": {"false"}, "TranscodingMaxAudioChannels": {"6"}, "VideoBitrate": {"12000000"},
		"AudioBitrate": {"384000"}, "AudioStreamIndex": {"1"}}
	if got.Encode() != want.Encode() {
		t.Error(got.Encode())
	}
	if list := f.play.Sessions.List(); list[0].PositionMs != 7000 || list[0].DurationMs != 30_000 {
		t.Error(list)
	}
	f.store.SetTrackSelection(strconv.Itoa(f.store.RatingKey(mkvID)), store.TrackSelection{SubtitleStreamIndex: new(2)})
	got = asked("&subtitles=burn&videoBitrate=3000")
	if got.Get("SubtitleStreamIndex") != "2" || got.Get("SubtitleMethod") != "Encode" || got.Get("VideoCodec") != "h264" ||
		got.Get("AudioCodec") != "aac" || got.Get("VideoBitrate") != "3000000" {
		t.Error(got.Encode())
	}
	// The same stream asked for again is left encoding; a different one replaces it.
	_, stopped := f.asked()
	if len(stopped) != 1 {
		t.Error(stopped)
	}
	asked("&subtitles=burn&videoBitrate=3000")
	if _, again := f.asked(); len(again) != 1 {
		t.Error(again)
	}
}

func TestSessionURLsReachNothingElse(t *testing.T) {
	f := newFixture(t)
	main := f.hlsPlayback(t, "")[1]
	segment := f.playlist(t, main)[1]
	base := segment[:strings.Index(segment, "hls1/")]
	query := segment[strings.Index(segment, "?"):]
	before, _ := f.asked()

	for _, u := range []string{
		base + "stream?static=true",
		base + "stream" + query,
		base + "..%2f..%2fSystem%2fInfo",
		base + "hls1/..%2f..%2fSystem%2fInfo/0.mp4" + query,
		base + "hls1%2fmain%2f0.mp4" + query,
		base + "hls1%5cmain%5c0.mp4" + query,
		strings.Replace(segment, "MediaSourceId=src", "MediaSourceId=other", 1),
		strings.Replace(segment, "/0.mp4", "/1.mp4", 1),
		segment + "&MediaSourceId=other",
		regexp.MustCompile(`&j2pSig=.*`).ReplaceAllString(segment, ""),
		regexp.MustCompile(`\?.*`).ReplaceAllString(main, ""),
		strings.Replace(segment, base, sessionBase+"client-session/", 1),
		sessionBase + "client-session/stream?static=true",
		base + "0/header",
		base + "0/0.m4s",
	} {
		if status, _ := f.get(t, u); status != 404 {
			t.Error(status, u)
		}
	}
	if after, _ := f.asked(); len(after) != len(before) {
		t.Error(after[len(before):])
	}
	if res, _ := f.request(t, "POST", segment, "X-Plex-Token", ""); res.StatusCode != 401 {
		t.Error(res.StatusCode)
	}
	if res, _ := f.request(t, "DELETE", segment); res.StatusCode != 405 || res.Header.Get("Allow") != "GET, HEAD" {
		t.Error(res.StatusCode)
	}
}

func TestPingAndStop(t *testing.T) {
	f := newFixture(t)
	main := f.hlsPlayback(t, "")[1]
	control := func(what string) {
		res, _ := f.request(t, "GET", "/video/:/transcode/universal/"+what+"?session=client-session")
		if res.StatusCode != 200 {
			t.Fatal(what, res.StatusCode)
		}
	}
	control("ping")
	control("stop")
	if _, stopped := f.asked(); !slices.Equal(stopped, []string{"j2p-client-session"}) {
		t.Error(stopped)
	}
	if status, _ := f.get(t, main); status != 404 || len(f.play.Sessions.List()) != 0 {
		t.Error(status)
	}
	if again := f.hlsPlayback(t, "")[1]; again == main {
		t.Error("the token was reused")
	}
}

func TestSessionURLsStopWithTheirToken(t *testing.T) {
	f := newFixture(t)
	main := f.hlsPlayback(t, "&X-Plex-Token=unused")[1]
	segment := f.playlist(t, main)[1]
	f.revoked.Store("t", true)
	for _, u := range []string{segment, main} {
		if status, _ := f.get(t, u); status != 404 {
			t.Error(status, u)
		}
	}
	if _, stopped := f.asked(); len(stopped) != 1 {
		t.Error(stopped)
	}
}

func TestNoURLIsIssuedIfAccessGoesWhileStarting(t *testing.T) {
	f := newFixture(t)
	withdraw := func() { f.revoked.Store("t", true) }
	f.onItem.Store(&withdraw)
	if status, body := f.start(t, "start.m3u8", mkvID, ""); status != 401 || strings.Contains(body, sessionBase) {
		t.Error(status, body)
	}
	if status, body := f.start(t, "start.mpd", mp4ID, ""); status != 401 || strings.Contains(body, "session/") {
		t.Error(status, body)
	}
	if upstream, _ := f.asked(); len(upstream) != 0 {
		t.Error(upstream)
	}
}

func TestDASH(t *testing.T) {
	f := newFixture(t)
	token := regexp.MustCompile(`session/([0-9a-f]{32})/`)
	status, mpd := f.start(t, "start.mpd", mkvID, "")
	if status != 200 || !strings.Contains(mpd, `codecs="avc1.424029"`) || strings.Contains(mpd, "SECRET") ||
		strings.Contains(mpd, "client-session") || !strings.Contains(mpd, `mediaPresentationDuration="PT0H0M30.000S"`) {
		t.Fatal(status, mpd)
	}
	base := sessionBase + token.FindStringSubmatch(mpd)[1] + "/"

	// A PS5 fetches the manifest twice and must get the same URLs; Jellyfin is not asked again.
	upstream, _ := f.asked()
	if _, again := f.start(t, "start.mpd", mkvID, ""); again != mpd {
		t.Error(again)
	}
	if after, stopped := f.asked(); len(after) != len(upstream) || len(stopped) != 0 {
		t.Error(after, stopped)
	}

	for rep, want := range map[string][2]string{"0": {"video/mp4", "VVVVVVVVVV"}, "1": {"audio/mp4", "AAAAAA"}} {
		res, body := f.request(t, "GET", base+rep+"/header", "X-Plex-Token", "")
		if res.StatusCode != 200 || res.Header.Get("Content-Type") != want[0] || !strings.Contains(body, "moov") {
			t.Error(rep, res.StatusCode, body)
		}
		res, body = f.request(t, "GET", base+rep+"/1.m4s", "X-Plex-Token", "")
		if res.StatusCode != 200 || res.Header.Get("Content-Type") != want[0] || !strings.HasSuffix(body, "mdat"+want[1]) ||
			res.ContentLength != int64(len(body)) {
			t.Error(rep, res.StatusCode, body)
		}
	}
	if after, _ := f.asked(); len(after) != len(upstream)+2 { // one init and one segment, for both tracks
		t.Error(after[len(upstream):])
	}
	for path, want := range map[string]int{base + "0/2.m4s": 502, base + "0/99999999999999999999.m4s": 502,
		base + "main.m3u8": 404, sessionBase + "client-session/0/0.m4s": 404} {
		if status, _ := f.get(t, path); status != want {
			t.Error(path, status)
		}
	}

	res, _ := f.request(t, "GET", "/video/:/transcode/universal/stop?session=client-session")
	if _, stopped := f.asked(); res.StatusCode != 200 || !slices.Equal(stopped, []string{"j2p-dash-client-session"}) {
		t.Error(stopped)
	}
	if status, _ := f.get(t, base+"0/0.m4s"); status != 404 || f.play.segments.bytes != 0 {
		t.Error(status, f.play.segments.bytes)
	}
}

func TestIdleStreamsStopTheirEncoding(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewSessions(func(string) func() bool { return func() bool { return true } })
		defer s.Close()
		token, _ := s.AssetToken("a", "item", "t")
		var closed atomic.Int32
		s.Attach(token, closer(func() { closed.Add(1) }))
		time.Sleep(idleLimit + 2*sweepInterval)
		synctest.Wait()
		if _, ok := s.Asset(token); ok || closed.Load() != 1 {
			t.Error(ok, closed.Load())
		}
	})
}

type closer func()

func (c closer) Close() { c() }

func TestSegmentCacheIsBoundedAcrossStreams(t *testing.T) {
	c := newSegmentCache(100)
	stream := func() *dashStream {
		d := &dashStream{}
		d.ctx, d.cancel = context.WithCancel(t.Context())
		return d
	}
	a, b := stream(), stream()
	var fetches int
	get := func(d *dashStream, index, size int) {
		data, err := c.get(t.Context(), segmentKey{d, index}, func(context.Context) ([]byte, error) {
			fetches++
			return make([]byte, size), nil
		})
		if err != nil || len(data) != size || c.bytes > 100 {
			t.Fatal(len(data), err, c.bytes)
		}
	}
	get(a, 0, 40)
	get(b, 0, 40)
	get(a, 0, 40) // held, and now used more recently than b's
	get(a, 1, 40) // which pushes out b's
	get(a, 0, 40)
	get(a, 2, 101) // never held
	if fetches != 4 || c.bytes != 80 {
		t.Error(fetches, c.bytes)
	}
	get(b, 0, 40)
	if fetches != 5 {
		t.Error(fetches)
	}
	a.cancel()
	c.drop(a)
	if c.bytes != 40 || len(c.entries) != 1 {
		t.Error(c.bytes, len(c.entries))
	}
}

func TestExpiredSegmentsAreFreed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newSegmentCache(100)
		d := &dashStream{}
		d.ctx, d.cancel = context.WithCancel(t.Context())
		defer d.cancel()
		c.mu.Lock()
		c.put(segmentKey{d, 0}, make([]byte, 40))
		c.mu.Unlock()
		time.Sleep(segmentTTL / 2)
		c.mu.Lock()
		c.put(segmentKey{d, 0}, make([]byte, 50)) // the timer of the one replaced must not free this one
		c.mu.Unlock()
		for _, want := range []int{50, 0} {
			time.Sleep(segmentTTL * 2 / 3)
			synctest.Wait()
			c.mu.Lock()
			if c.bytes != want || len(c.entries) != c.order.Len() || (len(c.entries) == 0) != (want == 0) {
				t.Error(c.bytes, len(c.entries), "want", want)
			}
			c.mu.Unlock()
		}
	})
}

func TestSegmentFetchesAreShared(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newSegmentCache(100)
		d := &dashStream{}
		d.ctx, d.cancel = context.WithCancel(context.Background())
		defer d.cancel()
		var fetches, abandoned atomic.Int32
		slow := func(ctx context.Context) ([]byte, error) {
			fetches.Add(1)
			select {
			case <-time.After(time.Second):
				return []byte("data"), nil
			case <-ctx.Done():
				abandoned.Add(1)
				return nil, ctx.Err()
			}
		}
		var wg sync.WaitGroup
		leaving, leave := context.WithCancel(context.Background())
		for _, ctx := range []context.Context{leaving, context.Background(), context.Background()} {
			wg.Go(func() {
				data, err := c.get(ctx, segmentKey{d, 0}, slow)
				if gone := ctx.Err() != nil; gone != errors.Is(err, context.Canceled) || !gone && !bytes.Equal(data, []byte("data")) {
					t.Error(data, err)
				}
			})
		}
		synctest.Wait()
		leave() // the others still want it
		wg.Wait()
		if fetches.Load() != 1 || abandoned.Load() != 0 {
			t.Error(fetches.Load(), abandoned.Load())
		}

		// Given up once nobody waits, and when the stream ends.
		ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
		defer cancel()
		if _, err := c.get(ctx, segmentKey{d, 1}, slow); err == nil {
			t.Error("no error")
		}
		synctest.Wait()
		if abandoned.Load() != 1 {
			t.Error(abandoned.Load())
		}
		time.AfterFunc(time.Millisecond, d.cancel)
		if _, err := c.get(context.Background(), segmentKey{d, 2}, slow); !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	})
}
