package playback

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

var lastPlayed = regexp.MustCompile(`"LastPlayedDate":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z",`)

// written is what has been changed in Jellyfin, once the reports which were waiting have been sent.
func (f *fixture) written() []string {
	f.play.reports.wg.Wait()
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.writes
	f.writes = nil
	return out
}

func TestTimelineSavesWatchState(t *testing.T) {
	f := newFixture(t)
	key := strconv.Itoa(f.store.RatingKey(mp4ID)) // 30 seconds long
	timeline := func(state string, ms int, more string) {
		t.Helper()
		res, body := f.request(t, "GET", "/:/timeline?ratingKey="+key+"&state="+state+"&time="+strconv.Itoa(ms)+
			"&duration=30000"+more)
		if res.StatusCode != 200 || body != "" {
			t.Fatal(res.StatusCode, body)
		}
	}
	report := func(path, rest string) string {
		return "POST " + path + ` {"ItemId":"` + mp4ID + `","MediaSourceId":"` + mp4ID + `",` + rest + "}"
	}
	session := `"PlaySessionId":"` + Key("c:"+key) + `","PlayMethod":"DirectPlay"`
	position := func(ticks int) string {
		return "POST /UserItems/" + mp4ID + `/UserData?userId=u {"PlaybackPositionTicks":` + strconv.Itoa(ticks) + "}"
	}
	check := func(want ...string) {
		t.Helper()
		got := f.written()
		for i := range got {
			got[i] = lastPlayed.ReplaceAllString(got[i], "")
		}
		if !slices.Equal(got, want) {
			t.Errorf("got %q\nwant %q", got, want)
		}
	}

	timeline("playing", 1000, "") // too early for a position to be saved
	check(report("/Sessions/Playing", session),
		report("/Sessions/Playing/Progress", `"PositionTicks":10000000,"IsPaused":false,`+session))
	timeline("paused", 12_000, "")
	check(report("/Sessions/Playing/Progress", `"PositionTicks":120000000,"IsPaused":true,`+session),
		position(120_000_000))
	list := f.play.Sessions.List()
	if len(list) != 1 || list[0].State != "paused" || list[0].PositionMs != 12_000 || list[0].DurationMs != 30_000 ||
		list[0].Mode != DirectPlay || list[0].Title != "Item "+key {
		t.Error(list)
	}
	timeline("stopped", 12_000, "")
	check(report("/Sessions/Playing/Stopped", `"PositionTicks":120000000,`+session), position(120_000_000))
	if len(f.play.Sessions.List()) != 0 {
		t.Error("still listed")
	}
	timeline("stopped", 500, "")
	check(report("/Sessions/Playing/Stopped", `"PositionTicks":5000000,`+session), position(0))
	timeline("stopped", 29_000, "")
	check(report("/Sessions/Playing/Stopped", `"PositionTicks":290000000,`+session),
		"POST /Users/u/PlayedItems/"+mp4ID+" ")

	// Hidden and unknown items, and no item at all, change nothing.
	for _, k := range []string{strconv.Itoa(f.store.RatingKey(hiddenID)), "1", ""} {
		if res, _ := f.request(t, "GET", "/:/progress?ratingKey="+k+"&state=stopped&time=1"); res.StatusCode != 200 {
			t.Error(res.StatusCode)
		}
	}
	check()
	if len(f.play.Sessions.List()) != 0 {
		t.Error("listed")
	}

	long := strings.Repeat("x", 64)
	timeline("playing", 0, "&session="+long+"a")
	timeline("playing", 0, "&session="+long+"b")
	if len(f.play.Sessions.List()) != 2 {
		t.Error("long session IDs were merged")
	}
}

// A browser asks for the file without the session identifier which its timeline carries.
func TestTimelineStopClearsTheStreamListing(t *testing.T) {
	f := newFixture(t)
	key := strconv.Itoa(f.store.RatingKey(mp4ID))
	get := func(path string) {
		t.Helper()
		if res, body := f.request(t, "GET", path); res.StatusCode != 200 {
			t.Fatal(res.StatusCode, body)
		}
	}
	timeline := "/:/timeline?ratingKey=" + key + "&time=1000&X-Plex-Session-Identifier=tab&state="

	get("/library/parts/" + key + "/0/file.mp4")
	title := f.play.Sessions.List()[0].Title
	get(timeline + "playing")
	if list := f.play.Sessions.List(); len(list) != 1 || list[0].SessionID != "tab" || list[0].Title != title {
		t.Error(list)
	}
	get("/library/parts/" + key + "/0/file.mp4") // a seek
	get(timeline + "stopped")
	if list := f.play.Sessions.List(); len(list) != 0 {
		t.Error("still listed", list)
	}
	f.written()
}

// A transcoding is reported under its own IDs, or Jellyfin takes it for direct play.
func TestTimelineReportsATranscoding(t *testing.T) {
	f := newFixture(t)
	key := strconv.Itoa(f.store.RatingKey(mp4ID))
	timeline := func(state string) []string {
		t.Helper()
		res, body := f.request(t, "GET", "/:/timeline?ratingKey="+key+"&time=1000&X-Plex-Session-Identifier=tab&state="+state)
		if res.StatusCode != 200 {
			t.Fatal(res.StatusCode, body)
		}
		// Only the reports matter here, not the resume positions saved beside them.
		return slices.DeleteFunc(f.written(), func(w string) bool { return strings.Contains(w, "/UserData?") })
	}
	check := func(got []string, device string, want ...string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("got %q, want %q", got, want)
		}
		for i, path := range want {
			if !strings.HasPrefix(got[i], "POST "+path+" ") {
				t.Errorf("got %q, want %s", got[i], path)
			}
		}
		last := got[len(got)-1]
		method := `"PlayMethod":"Transcode"`
		if device == "" {
			method = `"PlayMethod":"DirectPlay"`
		}
		if !strings.Contains(last, `"PlaySessionId":"`+cmp.Or(device, "tab")+`",`+method) {
			t.Error(last)
		}
	}
	// The client says that it is buffering before it asks for the stream.
	check(timeline("buffering"), "", "/Sessions/Playing", "/Sessions/Playing/Progress")

	// As from a browser, without the session identifier.
	res, body := f.request(t, "GET", "/video/:/transcode/universal/start.mpd?path=/library/metadata/"+key)
	if res.StatusCode != 200 {
		t.Fatal(res.StatusCode, body)
	}
	device := "j2p-dash-" + Key("c-"+key)
	check(timeline("playing"), device, "/Sessions/Playing/Stopped", "/Sessions/Playing", "/Sessions/Playing/Progress")
	check(timeline("playing"), device, "/Sessions/Playing/Progress")

	// The stream may be ended before the client says that it has stopped.
	f.play.Sessions.Stop("c-" + key)
	check(timeline("stopped"), device, "/Sessions/Playing/Stopped")
}

func TestScrobble(t *testing.T) {
	f := newFixture(t)
	key := strconv.Itoa(f.store.RatingKey(mp4ID))
	for path, want := range map[string]string{
		"/:/scrobble?key=" + key:                                       "POST /Users/u/PlayedItems/" + mp4ID + " ",
		"/:/unscrobble?key=" + key:                                     "DELETE /Users/u/PlayedItems/" + mp4ID + " ",
		"/:/scrobble?key=" + strconv.Itoa(f.store.RatingKey(hiddenID)): "",
	} {
		if res, body := f.request(t, "GET", path); res.StatusCode != 200 || body != "" {
			t.Error(path, res.StatusCode, body)
		}
		if got := strings.Join(f.written(), ";"); got != want {
			t.Error(path, got)
		}
	}
	if res, body := f.request(t, "GET", "/:/scrobble"); res.StatusCode != 400 || body != "Missing key" {
		t.Error(res.StatusCode, body)
	}
}

func TestTrackSelection(t *testing.T) {
	f := newFixture(t)
	ratingKey := f.store.RatingKey(mkvID)
	key := strconv.Itoa(ratingKey)
	stream := func(i int) string { return strconv.Itoa(ratingKey*1000 + i) }
	selected := func() (audio, subtitle int) {
		s := f.store.TrackSelection(key)
		deref := func(p *int) int {
			if p == nil {
				return -99
			}
			return *p
		}
		return deref(s.AudioStreamIndex), deref(s.SubtitleStreamIndex)
	}
	for _, c := range []struct {
		method, query   string
		audio, subtitle int
	}{
		{"PUT", "?audioStreamID=" + stream(1) + "&subtitleStreamID=" + stream(2), 1, 2},
		{"PUT", "?subtitleStreamID=0", 1, -1},
		{"POST", "?subtitleStreamID=" + stream(2), 1, 2},
		{"PUT", "?audioStreamID=junk&subtitleStreamID=junk", 1, 2},
		{"PUT", "?subtitleStreamID=", 1, -1},
	} {
		res, _ := f.request(t, c.method, "/library/parts/"+key+c.query)
		if audio, subtitle := selected(); res.StatusCode != 200 || audio != c.audio || subtitle != c.subtitle {
			t.Error(c, res.StatusCode, audio, subtitle)
		}
	}
	hidden := "/library/parts/" + strconv.Itoa(f.store.RatingKey(hiddenID))
	if res, _ := f.request(t, "PUT", hidden+"?subtitleStreamID=0"); res.StatusCode != 404 {
		t.Error(res.StatusCode)
	}
}
