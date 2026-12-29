package library

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

type answer struct {
	MediaContainer struct {
		Size                int
		PlayQueueID         int
		PlayQueueTotalCount int
		PlayQueueShuffled   bool
		Metadata            []struct {
			Title           string
			PlayQueueItemID int
		}
		Hub []struct {
			Title, HubIdentifier string
			Metadata             []struct{ Title string }
		}
	}
}

func decode(t *testing.T, w *httptest.ResponseRecorder) (a answer) {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
		t.Fatal(err)
	}
	return a
}

func (f *fixture) post(target string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "http://localhost/", nil)
	r.RequestURI = target
	r.Header.Set("X-Plex-Token", "token")
	r.Header.Set("Accept", "application/json")
	w := httptest.NewRecorder()
	f.api.ServeHTTP(w, r)
	return w
}

func (f *fixture) json(target string) *httptest.ResponseRecorder {
	return f.call(target, "Accept", "application/json")
}

func TestHubsAndSearch(t *testing.T) {
	f := newFixture(t, "family", films, nil)
	home := decode(t, f.json("/hubs")).MediaContainer
	if len(home.Hub) != 1 || home.Hub[0].Title != "Recently Added - Films" {
		t.Errorf("home: %+v", home.Hub)
	}
	section := decode(t, f.json("/hubs/sections/1")).MediaContainer
	if len(section.Hub) != 2 || section.Hub[1].HubIdentifier != "movie.toprated.1" {
		t.Errorf("section: %+v", section.Hub)
	}
	found := decode(t, f.json("/hubs/search?query=Seen")).MediaContainer
	if len(found.Hub) != 3 || len(found.Hub[0].Metadata) != 1 || found.Hub[1].Metadata == nil {
		t.Errorf("search: %+v", found.Hub)
	}
	for _, target := range []string{"/search?query=Seen", "/library/search?query=Seen"} {
		if got := decode(t, f.json(target)).MediaContainer; len(got.Metadata) != 1 {
			t.Errorf("%s: %+v", target, got)
		}
	}
	for _, target := range []string{"/hubs/continueWatching", "/hubs/continueWatching/items",
		"/hubs/sections/1/continueWatching/items", "/hubs/sections/9", "/playlists/all", "/search"} {
		if got := decode(t, f.json(target)).MediaContainer; got.Size != 0 {
			t.Errorf("%s: %+v", target, got)
		}
	}
}

func TestPlayQueues(t *testing.T) {
	f := newFixture(t, "family", films, nil)
	key := strconv.Itoa(f.store.RatingKey(visibleID))
	uri := "/playQueues?uri=library%3A%2F%2Fx%2Fitem%2F%252Flibrary%252Fmetadata%252F" + key
	queue := decode(t, f.post(uri)).MediaContainer
	if queue.PlayQueueTotalCount != 1 || len(queue.Metadata) != 1 || queue.Metadata[0].PlayQueueItemID == 0 {
		t.Fatalf("queue: %+v", queue)
	}
	first := "/playQueues/" + strconv.Itoa(queue.PlayQueueID)
	if got := decode(t, f.json(first+"/shuffle")).MediaContainer; !got.PlayQueueShuffled {
		t.Error("not shuffled")
	}

	hidden := f.post("/playQueues?key=" + hiddenID)
	if hidden.Code == http.StatusOK {
		t.Errorf("hidden item queued: %s", hidden.Body)
	}
	for target, want := range map[string]int{"/playQueues": 400, "/playQueues?uri=%25zz": 400, "/playQueues?key=999": 404} {
		if got := f.post(target).Code; got != want {
			t.Errorf("%s: %d", target, got)
		}
	}

	for range maxQueues {
		f.post(uri)
	}
	if got := f.json(first).Code; got != http.StatusNotFound {
		t.Errorf("oldest queue kept: %d", got)
	}
	if got := len(f.lib.queues.byID); got != maxQueues {
		t.Errorf("%d queues", got)
	}
}
