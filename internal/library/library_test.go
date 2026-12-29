package library

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

var (
	hiddenID  = strings.Repeat("f", 32)
	visibleID = strings.Repeat("a", 32)
	personID  = strings.Repeat("b", 32)
	seriesID  = strings.Repeat("c", 32)
	libraryID = strings.Repeat("d", 32)
)

type anyone struct{}

func (anyone) Authenticate(context.Context, string, string) bool { return true }
func (anyone) Watch(string) func() bool                          { return func() bool { return true } }

type fixture struct {
	api   *plexapi.API
	lib   *Library
	store *store.Store

	mu       sync.Mutex
	upstream []string
}

type object = map[string]any

// newFixture is a library over a Jellyfin where the user "family" cannot see hiddenID, though the API
// key can fetch anything. item is what every other item looks like.
func newFixture(t *testing.T, username string, views []object, item object) *fixture {
	t.Helper()
	f := &fixture{}
	movie := object{"Id": visibleID, "Name": "Seen", "Type": "Movie", "SeriesId": seriesID,
		"People": []object{{"Id": personID, "Name": "Someone", "Type": "Actor"}}}
	for k, v := range item {
		movie[k] = v
	}
	jf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.upstream = append(f.upstream, r.Method+" "+r.URL.Path)
		f.mu.Unlock()
		if r.Header.Get("X-Emby-Token") != "SECRET" || strings.Contains(r.URL.RawQuery, "SECRET") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		send := func(v any) { json.NewEncoder(w).Encode(v) }
		parts := strings.Split(r.URL.Path, "/")
		switch {
		case r.URL.Path == "/Users":
			send([]object{
				{"Id": "admin-id", "Name": "root", "Policy": object{"IsAdministrator": true}},
				{"Id": "family-id", "Name": "Family", "Policy": object{"IsAdministrator": false}},
			})
		case strings.HasSuffix(r.URL.Path, "/Views"):
			send(object{"Items": views})
		case strings.Contains(r.URL.Path, "/Images/"):
			w.Header().Set("Content-Type", "image/png")
			w.Write([]byte("png"))
		case len(parts) == 5 && parts[3] == "Items" && parts[4] != "Latest" && parts[4] != "Resume":
			if parts[4] == hiddenID {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			one := object{}
			for k, v := range movie {
				one[k] = v
			}
			one["Id"] = parts[4]
			send(one)
		case len(parts) == 4 && parts[3] == "Items":
			count := 1
			if r.URL.Query().Get("ParentId") == "shows-only" && r.URL.Query().Get("IncludeItemTypes") == "Movie" {
				count = 0
			}
			send(object{"Items": []object{movie}, "TotalRecordCount": count})
		case strings.HasSuffix(r.URL.Path, "/Latest"), strings.HasSuffix(r.URL.Path, "/Ancestors"):
			send([]object{})
		default:
			send(object{"Items": []object{}})
		}
	}))
	t.Cleanup(jf.Close)

	st, err := store.Open(t.TempDir(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	log := slog.New(slog.DiscardHandler)
	f.store = st
	f.lib = New(jellyfin.New(jf.URL, "SECRET", username, log), st, log)
	f.api = plexapi.New(plexapi.Options{
		Config: config.Config{}, Store: st, Log: log, Auth: anyone{},
		Sections: func(ctx context.Context) ([]store.Section, error) { return f.lib.Refresh(ctx, false) },
	})
	f.lib.Register(f.api)
	return f
}

var films = []object{{"Id": libraryID, "Name": "Films", "CollectionType": "movies"}}

func (f *fixture) call(target string, header ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, "http://localhost/", nil)
	r.RequestURI = target
	r.Header.Set("X-Plex-Token", "token")
	for i := 0; i+1 < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	f.api.ServeHTTP(w, r)
	return w
}

func (f *fixture) asked(match func(string) bool) (found []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.upstream {
		if match(r) {
			found = append(found, r)
		}
	}
	return found
}

func TestUnknownUserIsNeverReplaced(t *testing.T) {
	f := newFixture(t, "famly", films, nil)
	for _, target := range []string{"/library/sections", "/media/providers"} {
		if code := f.call(target).Code; code != http.StatusInternalServerError {
			t.Errorf("%s: %d", target, code)
		}
	}
	if got := f.asked(func(r string) bool { return strings.Contains(r, "-id") }); len(got) != 0 {
		t.Errorf("looked as another user: %v", got)
	}
}

func TestItemsAreCheckedBeforeTheAPIKeyIsUsed(t *testing.T) {
	f := newFixture(t, "family", films, nil)
	hidden := strconv.Itoa(f.store.RatingKey(hiddenID))
	for _, key := range []string{hidden, hiddenID} {
		base := "/library/metadata/" + key
		for _, target := range []string{base + "/thumb", base + "/art/1", base + "/banner",
			"/photo/:/transcode?url=" + base + "/thumb",
			"/photo/:/transcode?url=http%3A%2F%2Fhost" + strings.ReplaceAll(base, "/", "%2F") + "%2Fthumb"} {
			if code := f.call(target).Code; code != http.StatusNotFound {
				t.Errorf("%s: %d", target, code)
			}
		}
		for _, target := range []string{base + "/related", "/hubs/metadata/" + key + "/related"} {
			if body := f.call(target).Body.String(); strings.Contains(body, "Hub") {
				t.Errorf("%s: %s", target, body)
			}
		}
		for _, target := range []string{base, base + "/children", base + "/allLeaves"} {
			if code := f.call(target).Code; code == http.StatusOK {
				t.Errorf("%s: %d", target, code)
			}
		}
	}
	for _, r := range f.asked(func(r string) bool { return strings.Contains(r, hiddenID) }) {
		if r != "GET /Users/family-id/Items/"+hiddenID {
			t.Errorf("asked %s", r)
		}
	}
}

func TestListedImagesNeedNoLookup(t *testing.T) {
	f := newFixture(t, "family", films, nil)
	section := strconv.Itoa(f.lib.Sections(t.Context())[0].ID)
	if code := f.call("/library/sections/" + section + "/all").Code; code != http.StatusOK {
		t.Fatal(code)
	}
	lookups := func() int {
		return len(f.asked(func(r string) bool {
			return strings.HasPrefix(r, "GET /Users/") && strings.Contains(r, "/Items/") && !strings.HasSuffix(r, "Latest")
		}))
	}
	for _, id := range []string{visibleID, personID, seriesID} {
		w := f.call("/library/metadata/" + strconv.Itoa(f.store.RatingKey(id)) + "/thumb/1")
		if w.Code != http.StatusOK || w.Body.String() != "png" || w.Header().Get("Content-Type") != "image/png" {
			t.Errorf("thumb of %s: %d %q", id, w.Code, w.Body)
		}
	}
	for _, target := range []string{"/library/sections/" + section + "/thumb",
		"/photo/:/transcode?url=/library/sections/" + section + "/art&width=99999"} {
		if code := f.call(target).Code; code != http.StatusOK {
			t.Errorf("%s: %d", target, code)
		}
	}
	if n := lookups(); n != 0 {
		t.Errorf("%d lookups", n)
	}
	other := strconv.Itoa(f.store.RatingKey(strings.Repeat("e", 32)))
	f.call("/library/metadata/" + other + "/thumb")
	f.call("/library/metadata/" + other + "/thumb")
	if n := lookups(); n != 1 {
		t.Errorf("%d lookups of an unlisted item", n)
	}
}

func TestMetadataRevealsNoPaths(t *testing.T) {
	for _, path := range []string{
		"/srv/zqroot/zqfilms/Zq Secret (2020)/zqrelease.mkv",
		`Q:\zqmedia\zqshows\zqepisode.mkv`,
		"https://zquser:zqpass@zqcdn.invalid:8443/zqdir/zqfile.mkv?zqsig=zqsignature",
	} {
		f := newFixture(t, "family", films, object{"Path": path, "MediaSources": []object{{
			"Path": path, "Id": "src1", "Container": "mkv", "RunTimeTicks": 600_000_000,
			"MediaStreams": []object{{"Type": "Video", "Index": 0, "Codec": "h264", "Width": 1280, "Height": 720}},
		}}})
		key := strconv.Itoa(f.store.RatingKey("item1"))
		for _, accept := range []string{"application/xml", "application/json"} {
			w := f.call("/library/metadata/"+key, "Accept", accept)
			body := strings.ToLower(w.Body.String())
			if w.Code != http.StatusOK || !strings.Contains(body, "/media/"+key+".mkv") {
				t.Fatalf("%d %s", w.Code, body)
			}
			for _, secret := range []string{"zqroot", "zqfilms", "zqrelease", "zqmedia", "zqpass", "zqcdn", "zqsig", "secret"} {
				if strings.Contains(body, secret) {
					t.Errorf("%s in %s", secret, body)
				}
			}
		}
	}
}

func TestMixedLibraryIsSplit(t *testing.T) {
	f := newFixture(t, "family", []object{
		{"Id": "mixed", "Name": "Local"}, {"Id": "shows-only", "Name": "Box", "CollectionType": nil},
		{"Id": "tunes", "Name": "Tunes", "CollectionType": "music"},
	}, nil)
	sections, err := f.lib.Refresh(t.Context(), false)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, s := range sections {
		got = append(got, s.Title+":"+string(s.Type))
	}
	want := []string{"Local (TV Shows):show", "Local (Movies):movie", "Box:show"}
	if !slices.Equal(got, want) {
		t.Errorf("got %v", got)
	}
	body := f.call("/media/providers").Body.String()
	if !strings.Contains(body, `title="Local (Movies)"`) {
		t.Error(body)
	}
}

func TestSectionEndpoints(t *testing.T) {
	f := newFixture(t, "family", films, object{"ProductionYear": 2019})
	id := strconv.Itoa(f.lib.Sections(t.Context())[0].ID)
	for _, sub := range []string{"", "/all", "/sorts", "/filters", "/prefs", "/collections", "/genre", "/genre/Drama",
		"/year", "/firstCharacter", "/onDeck", "/newest", "/unwatched", "/refresh"} {
		if w := f.call("/library/sections/"+id+sub, "Accept", "application/json"); w.Code != http.StatusOK {
			t.Errorf("%q: %d %s", sub, w.Code, w.Body)
		}
	}
	for _, target := range []string{"/library/sections", "/library/recentlyAdded", "/library/onDeck"} {
		if w := f.call(target); w.Code != http.StatusOK {
			t.Errorf("%s: %d", target, w.Code)
		}
	}
	if body := f.call("/library/sections/" + id + "/all").Body.String(); !strings.Contains(body, `<Video ratingKey=`) {
		t.Error(body)
	}
}

func TestMapper(t *testing.T) {
	st, err := store.Open(t.TempDir(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	l := New(nil, st, nil)
	var item jellyfin.Item
	if err := json.Unmarshal([]byte(`{"Id":"caef1f9e1aeb1c05edacad4d159f4c16","Name":"Kim","Type":"Movie",
		"ProductionYear":2019,"RunTimeTicks":71322240000,"ProviderIds":{"Tmdb":"591273","Imdb":"tt11052808"},
		"Genres":["Sci Fi & Co"],"ImageTags":{"Primary":"t"},"BackdropImageTags":["b"],"CommunityRating":6.25,
		"MediaSources":[{"Id":"s","Container":"mov,mp4,m4a","Bitrate":2114796,"RunTimeTicks":71322240000,
		"MediaStreams":[{"Type":"Video","Index":0,"Codec":"h264","Width":1920,"Height":1080,"AverageFrameRate":23.976},
		{"Type":"Audio","Index":1,"Codec":"aac","Channels":2,"IsDefault":true},
		{"Type":"Subtitle","Index":2,"Codec":"subrip","Language":"zho","IsExternal":true}]}]}`), &item); err != nil {
		t.Fatal(err)
	}
	got := l.Map(item, &store.Section{ID: 1}, MapOptions{Full: true})
	media := got.Media[0]
	part := media.Part[0]
	if got.Duration != 7_132_224 || got.Year != 2019 || got.Rating != 6.3 || media.Container != "mp4" ||
		media.VideoCodec != "h264" || media.AspectRatio != 1.78 || media.VideoFrameRate != "24p" ||
		part.Size <= 1_000_000_000 || len(part.Stream) != 3 || got.Genre[0].Filter != "genre=Sci%20Fi%20%26%20Co" {
		t.Errorf("%+v %+v", got, part)
	}
	sub := part.Stream[2]
	if sub.Codec != "srt" || sub.Index != nil || sub.Key != "/library/streams/"+strconv.Itoa(sub.ID)+"?format=srt" {
		t.Errorf("%+v", sub)
	}

	ts := l.Map(jellyfin.Item{ID: "ts1", Type: "Movie", MediaSources: []jellyfin.MediaSource{
		{Container: "ts", Path: "/srv/a.ts"}}}, nil, MapOptions{})
	if m := ts.Media[0]; m.Container != "mpegts" || !strings.HasSuffix(m.Part[0].File, ".ts") {
		t.Errorf("%+v", m)
	}
}

func TestClassifyClient(t *testing.T) {
	for product, want := range map[string]ClientKind{
		"Plex for PlayStation": PlayStation, "Plex for Android": Native, "Plex Web": Web, "Some TV": PlayStation,
	} {
		if got := ClassifyClient("", product, "", ""); got != want {
			t.Errorf("%s: %s", product, got)
		}
	}
}
