package playback

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

type anyone struct{}

func (anyone) Authenticate(context.Context, string, string) bool { return true }
func (anyone) Watch(string) func() bool                          { return func() bool { return true } }

const film = "0123456789"

var (
	mp4ID    = strings.Repeat("a", 32)
	mkvID    = strings.Repeat("b", 32)
	hiddenID = strings.Repeat("f", 32)
)

type fixture struct {
	url   string
	store *store.Store
	play  *Playback

	open  atomic.Int32 // upstream streams in progress
	stall atomic.Int64 // how long a stream waits before answering; then it never ends

	revoked sync.Map // Plex tokens which are withdrawn
	onItem  atomic.Pointer[func()]

	mu       sync.Mutex
	upstream []string // what was asked of the HLS streams
	stopped  []string // the play sessions whose encoding was ended

	writes        []string // the changes made to watch state
	subtitles     []string // the subtitle tracks asked for
	subtitleBytes atomic.Int64
	chunked       atomic.Bool // subtitles are sent without a length
}

func (f *fixture) watch(token string) func() bool {
	return func() bool { _, gone := f.revoked.Load(token); return !gone }
}

func (f *fixture) asked() (upstream, stopped []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.upstream), slices.Clone(f.stopped)
}

// hls answers as Jellyfin's HLS endpoints do, quoting the key in its URIs as Jellyfin does.
func (f *fixture) hls(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.upstream = append(f.upstream, r.URL.RequestURI())
	f.mu.Unlock()
	const query = "MediaSourceId=src&runtimeTicks=0&ApiKey=SECRET"
	_, ref, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/videos/"), "/")
	switch ref {
	case "master.m3u8":
		io.WriteString(w, "#EXTM3U\n"+
			`#EXT-X-MEDIA:TYPE=SUBTITLES,URI="src/Subtitles/2/subtitles.m3u8?api_key=SECRET"`+"\n"+
			"#EXT-X-STREAM-INF:CODECS=\"avc1.424029,mp4a.40.2\"\nmain.m3u8?"+query+"\n"+
			`#EXT-X-IMAGE-STREAM-INF:URI="Trickplay/320/tiles.m3u8?api_key=SECRET"`+"\n")
	case "main.m3u8":
		io.WriteString(w, "#EXTM3U\r\n#EXT-X-MAP:URI=\"hls1/main/-1.mp4?"+query+"\"\r\n#EXTINF:3.0,\r\n"+
			"hls1/main/0.mp4?"+query+"\r\n#EXTINF:2.5,\r\nhls1/main/1.mp4?"+query+"\r\n")
	case "src/Subtitles/2/subtitles.m3u8":
		io.WriteString(w, "#EXTM3U\n#EXTINF:30,\nstream.vtt?api_key=SECRET\n")
	case "hls1/main/-1.mp4":
		w.Write(testInit())
	case "hls1/main/0.mp4", "hls1/main/1.mp4":
		w.Write(testSegment())
	default:
		io.WriteString(w, "media-bytes")
	}
}

// subtitle answers for track 2: with a short text, or with as many bytes as have been set.
func (f *fixture) subtitle(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.subtitles = append(f.subtitles, r.URL.RequestURI())
	f.mu.Unlock()
	if !strings.Contains(r.URL.Path, "/Subtitles/2/") {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	size := f.subtitleBytes.Load()
	if size == 0 {
		io.WriteString(w, "\uFEFFWEBVTT\r\n\r\n{\\an8}Hi\r\n")
		return
	}
	if !f.chunked.Load() {
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
	chunk := []byte(strings.Repeat("a", 64<<10))
	for size > 0 {
		n, err := w.Write(chunk[:min(size, int64(len(chunk)))])
		if err != nil {
			return
		}
		size -= int64(n)
	}
}

// newFixture serves playback over a Jellyfin with an MP4 and an MKV film.
func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{}
	f.stall.Store(-1)
	log := slog.New(slog.DiscardHandler)
	jf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// A stream's segments are asked for with the query of Jellyfin's own URIs, key and all.
		if r.Header.Get("X-Emby-Token") != "SECRET" ||
			!strings.HasPrefix(r.URL.Path, "/videos/") && strings.Contains(r.URL.RawQuery, "SECRET") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodDelete && r.URL.Path == "/Videos/ActiveEncodings" {
			f.mu.Lock()
			f.stopped = append(f.stopped, r.URL.Query().Get("PlaySessionId"))
			f.mu.Unlock()
			return
		}
		if strings.HasPrefix(r.URL.Path, "/videos/") {
			f.hls(w, r)
			return
		}
		if strings.Contains(r.URL.Path, "/Subtitles/") {
			f.subtitle(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			body, _ := io.ReadAll(r.Body)
			f.mu.Lock()
			f.writes = append(f.writes, r.Method+" "+r.URL.RequestURI()+" "+string(body))
			f.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		id := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
		send := func(v any) { json.NewEncoder(w).Encode(v) }
		type object = map[string]any
		switch {
		case r.URL.Path == "/Users":
			send([]object{{"Id": "u", "Name": "family"}})
		case strings.HasSuffix(r.URL.Path, "/Views"):
			send(object{"Items": []object{{"Id": "films", "Name": "Films", "CollectionType": "movies"}}})
		case strings.HasSuffix(r.URL.Path, "/stream"):
			if r.URL.Query().Get("static") != "true" || r.URL.Query().Get("MediaSourceId") == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if stall := time.Duration(f.stall.Load()); stall >= 0 {
				f.open.Add(1)
				defer f.open.Add(-1)
				select {
				case <-time.After(stall):
					w.Write(make([]byte, 64<<10))
					w.(http.Flusher).Flush()
				case <-r.Context().Done():
				}
				<-r.Context().Done()
				return
			}
			w.Header().Set("Content-Type", "application/x-www-form-urlencoded")
			http.ServeContent(w, r, "", time.Time{}, strings.NewReader(film))
		case strings.HasSuffix(r.URL.Path, "/Ancestors"):
			send([]object{})
		case (id == mp4ID || id == mkvID) && strings.Contains(r.URL.Path, "/Items/"):
			if hook := f.onItem.Load(); hook != nil {
				(*hook)()
			}
			name, container := "Film", "mp4"
			if id == mkvID {
				name, container = "Other", "mkv"
			}
			send(object{"Id": id, "Name": name, "Type": "Movie", "ParentId": "films", "RunTimeTicks": 300_000_000,
				"MediaSources": []object{{"Id": "src", "Container": container, "Size": 200_000,
					"Path": "/srv/private/" + name, "MediaStreams": []object{
						{"Type": "Video", "Index": 0, "Codec": "h264"},
						{"Type": "Audio", "Index": 1, "Codec": "aac", "IsDefault": true},
						{"Type": "Subtitle", "Index": 2, "Codec": "subrip"},
					}}}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(jf.Close)

	st, err := store.Open(t.TempDir(), log)
	if err != nil {
		t.Fatal(err)
	}
	f.store = st
	client := jellyfin.New(jf.URL, "SECRET", "family", log)
	lib := library.New(client, st, log)
	f.play = New(Options{Store: st, Jellyfin: client, Library: lib, Log: log, Watch: f.watch,
		ASSSidecar: func() bool { return true }})
	t.Cleanup(f.play.Close)
	api := plexapi.New(plexapi.Options{Config: config.Config{PlexPort: 32400}, Store: st, Log: log,
		Auth: anyone{}, Transcodes: f.play.Transcodes})
	lib.Register(api)
	f.play.Register(api)

	srv, err := server.New(server.Options{Handler: api, Log: log})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(listener)
	t.Cleanup(func() { srv.Close() })
	f.url = "http://" + listener.Addr().String()
	return f
}

func (f *fixture) request(t *testing.T, method, path string, header ...string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, f.url+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Headers given come last, and so win.
	header = append([]string{"X-Plex-Token", "t", "X-Plex-Client-Identifier", "c"}, header...)
	for i := 0; i < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res, string(body)
}

func (f *fixture) decide(t *testing.T, id, product, query string) (container map[string]any, part map[string]any) {
	t.Helper()
	path := url.QueryEscape("/library/metadata/" + strconv.Itoa(f.store.RatingKey(id)))
	res, body := f.request(t, "GET", "/video/:/transcode/universal/decision?path="+path+query,
		"Accept", "application/json", "X-Plex-Product", product)
	var answer struct{ MediaContainer map[string]any }
	if err := json.Unmarshal([]byte(body), &answer); err != nil || res.StatusCode != 200 {
		t.Fatal(res.StatusCode, body, err)
	}
	if strings.Contains(body, "private") || strings.Contains(body, "SECRET") {
		t.Error("leaked", body)
	}
	item := answer.MediaContainer["Metadata"].([]any)[0].(map[string]any)
	media := item["Media"].([]any)[0].(map[string]any)
	if media["selected"] != true {
		t.Error("media not selected", body)
	}
	return answer.MediaContainer, media["Part"].([]any)[0].(map[string]any)
}

func TestDecisionEndpoint(t *testing.T) {
	f := newFixture(t)
	key := f.store.RatingKey(mkvID)
	f.store.SetTrackSelection(strconv.Itoa(key), store.TrackSelection{SubtitleStreamIndex: new(2)})

	mc, part := f.decide(t, mp4ID, "Plex Web", "&protocol=http")
	if mc["mdeDecisionCode"] != 1000.0 || mc["generalDecisionCode"] != nil || part["decision"] != "directplay" ||
		part["key"] == nil || mc["librarySectionTitle"] != "Films" || mc["resourceSession"] == "" {
		t.Error(mc, part)
	}

	mc, part = f.decide(t, mkvID, "Plex Web", "&session=s%3A1")
	if mc["generalDecisionCode"] != 1001.0 || mc["directPlayDecisionCode"] != 3000.0 || mc["resourceSession"] != "s1" ||
		mc["directPlayDecisionText"] != "Web client requires mp4 container for direct play (got mkv)." {
		t.Error(mc)
	}
	if part["decision"] != "transcode" || part["protocol"] != "hls" || part["container"] != "mpegts" ||
		part["key"] != nil || part["file"] != nil || part["size"] != nil {
		t.Error(part)
	}
	streams := part["Stream"].([]any)
	for i, want := range [][2]string{{"copy", "segments-video"}, {"copy", "segments-audio"}, {"copy", "sidecar"}} {
		s := streams[i].(map[string]any)
		if s["decision"] != want[0] || s["location"] != want[1] {
			t.Error(i, s)
		}
	}
	if s := streams[2].(map[string]any); s["format"] != "srt" ||
		s["key"] != "/library/streams/"+strconv.Itoa(key*1000+2)+"?format=srt" {
		t.Error(s)
	}
	choice, ok := f.play.Sessions.Chosen("s:1", "c", strconv.Itoa(key))
	if !ok || choice.ItemID != mkvID || choice.MediaSourceID != "src" || *choice.SubtitleStreamIndex != 2 ||
		*choice.AudioStreamIndex != 1 {
		t.Error(choice, ok)
	}

	_, part = f.decide(t, mkvID, "Plex Web", "&subtitles=burn")
	if s := part["Stream"].([]any)[2].(map[string]any); s["burn"] != true || s["location"] != "burn" || s["key"] != nil {
		t.Error(s)
	}

	res, body := f.request(t, "GET", "/video/:/transcode/universal/decision?path="+
		url.QueryEscape("/library/metadata/"+strconv.Itoa(key)), "X-Plex-Product", "Plex Web")
	if res.StatusCode != 200 || !strings.Contains(body, `directPlayDecisionCode="3000"`) ||
		!strings.Contains(body, `<Video `) || !strings.Contains(body, `decision="transcode"`) {
		t.Error(res.StatusCode, body)
	}
	for path, status := range map[string]int{"": 404, "?path=/library/metadata/1": 404, "?path=%25zz": 400} {
		if res, _ := f.request(t, "GET", "/video/:/transcode/universal/decision"+path); res.StatusCode != status {
			t.Errorf("%q: %d", path, res.StatusCode)
		}
	}
}

func TestDirectPlay(t *testing.T) {
	f := newFixture(t)
	part := "/library/parts/" + strconv.Itoa(f.store.RatingKey(mp4ID)) + "/1/file.mp4"

	res, body := f.request(t, "GET", part)
	if res.StatusCode != 200 || body != film || res.ContentLength != 10 ||
		res.Header.Get("Content-Type") != "video/mp4" || res.Header.Get("Accept-Ranges") != "bytes" {
		t.Error(res.StatusCode, body, res.Header)
	}
	res, body = f.request(t, "GET", part, "Range", "bytes=2-4")
	if res.StatusCode != 206 || body != "234" || res.Header.Get("Content-Range") != "bytes 2-4/10" {
		t.Error(res.StatusCode, body, res.Header)
	}
	if res, _ := f.request(t, "GET", part, "Range", "bytes=100-"); res.StatusCode != 416 {
		t.Error(res.StatusCode)
	}
	res, body = f.request(t, "HEAD", part)
	if res.StatusCode != 200 || body != "" || res.ContentLength != 10 || res.Header.Get("Content-Type") != "video/mp4" {
		t.Error(res.StatusCode, res.Header)
	}
	for _, path := range []string{"/library/parts/1", "/library/parts/" + strconv.Itoa(f.store.RatingKey(hiddenID))} {
		if res, body := f.request(t, "GET", path); res.StatusCode < 400 || strings.Contains(body, film) {
			t.Error(path, res.StatusCode, body)
		}
	}
}

func TestSessionsListPingAndStop(t *testing.T) {
	f := newFixture(t)
	key := strconv.Itoa(f.store.RatingKey(mp4ID))
	list := func() string {
		res, body := f.request(t, "GET", "/status/sessions", "Accept", "application/json")
		if res.StatusCode != 200 {
			t.Fatal(res.StatusCode)
		}
		return strings.TrimSpace(body)
	}
	if got := list(); got != `{"MediaContainer":{"size":0,"Metadata":[]}}` {
		t.Error(got)
	}

	f.request(t, "GET", "/library/parts/"+key, "X-Plex-Product", "Plex Web")
	want := `{"MediaContainer":{"size":1,"Metadata":[{"ratingKey":"` + key + `","key":"/library/metadata/` + key +
		`","title":"Film","type":"movie","viewOffset":0,"duration":30000,"sessionKey":"c:` + key +
		`","Player":{"machineIdentifier":"c","platform":"Unknown","product":"Plex Web","state":"playing"},` +
		`"Session":{"id":"c:` + key + `","bandwidth":0,"location":"lan"}}]}}`
	if got := list(); got != want {
		t.Error(got)
	}
	_, body := f.request(t, "GET", "/status/sessions")
	if !strings.Contains(body, `<Video ratingKey="`+key+`"`) || !strings.Contains(body, `<Player machineIdentifier="c"`) {
		t.Error(body)
	}
	if f.play.Transcodes() != 0 {
		t.Error("direct play counted as a transcode")
	}

	for _, action := range []string{"ping", "stop"} {
		res, body := f.request(t, "GET", "/video/:/transcode/universal/"+action+"?session=c:"+key)
		if res.StatusCode != 200 || body != "" {
			t.Error(action, res.StatusCode, body)
		}
	}
	if len(f.play.Sessions.List()) != 0 {
		t.Error("still listed")
	}
}

func TestUpstreamStreamEndsWithTheClient(t *testing.T) {
	f := newFixture(t)
	part := "/library/parts/" + strconv.Itoa(f.store.RatingKey(mp4ID))
	wait := func(what string, want int32) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); f.open.Load() != want; time.Sleep(10 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal(what)
			}
		}
	}
	// Leaving during the stream, and leaving before Jellyfin has answered.
	for _, stall := range []time.Duration{0, time.Minute} {
		f.stall.Store(int64(stall))
		conn, err := net.Dial("tcp", strings.TrimPrefix(f.url, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(conn, "GET "+part+"?X-Plex-Token=t HTTP/1.1\r\nHost: localhost\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		wait("no upstream stream", 1)
		if stall == 0 {
			conn.SetReadDeadline(time.Now().Add(5 * time.Second))
			head := make([]byte, 12)
			if _, err := io.ReadFull(conn, head); err != nil || string(head) != "HTTP/1.1 200" {
				t.Fatal(string(head), err)
			}
		}
		conn.Close()
		wait("upstream stream left open", 0)
	}
}
