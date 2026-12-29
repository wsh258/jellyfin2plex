package library

import (
	"cmp"
	"math/rand/v2"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
)

const (
	maxQueues = 200
	// A longer URI from a client is not kept.
	maxSourceURI = 2048
)

type queueEntry struct {
	id        int
	ratingKey string
}

type playQueue struct {
	id        int
	sourceURI string
	items     []queueEntry // never changed once stored
	selected  int          // index into items
	shuffled  bool
	version   int
}

// playQueues are the latest queues made, by ID.
type playQueues struct {
	mu               sync.Mutex
	lastID, lastItem int
	byID             map[int]playQueue
}

// add gives the queue and its items their IDs, and forgets the oldest queue if there are too many.
func (q *playQueues) add(queue playQueue) playQueue {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.byID == nil {
		q.byID = map[int]playQueue{}
	}
	q.lastID++
	queue.id = q.lastID
	for i := range queue.items {
		q.lastItem++
		queue.items[i].id = q.lastItem
	}
	q.byID[queue.id] = queue
	delete(q.byID, queue.id-maxQueues)
	return queue
}

// change applies a change to a queue, if it is known, and returns the result.
func (q *playQueues) change(id string, change func(*playQueue)) (playQueue, bool) {
	n, err := strconv.Atoi(id)
	q.mu.Lock()
	defer q.mu.Unlock()
	queue, ok := q.byID[n]
	if err != nil || !ok {
		return playQueue{}, false
	}
	if change != nil {
		change(&queue)
		q.byID[n] = queue
	}
	return queue, true
}

type playQueueList struct {
	MediaList
	ID               int          `xml:"playQueueID,attr" json:"playQueueID"`
	SelectedItemID   int          `xml:"playQueueSelectedItemID,attr" json:"playQueueSelectedItemID"`
	SelectedOffset   int          `xml:"playQueueSelectedItemOffset,attr" json:"playQueueSelectedItemOffset"`
	SelectedMetadata string       `xml:"playQueueSelectedMetadataItemID,attr" json:"playQueueSelectedMetadataItemID"`
	Shuffled         plexapi.Flag `xml:"playQueueShuffled,attr" json:"playQueueShuffled"`
	SourceURI        string       `xml:"playQueueSourceURI,attr" json:"playQueueSourceURI"`
	TotalCount       int          `xml:"playQueueTotalCount,attr" json:"playQueueTotalCount"`
	Version          int          `xml:"playQueueVersion,attr" json:"playQueueVersion"`
}

func (l *Library) registerQueues(api *plexapi.API) {
	api.Handle(`/playQueues`, l.createQueue)
	api.Handle(`/playQueues/([0-9]+)(?:/(shuffle|unshuffle|reset|items))?`, l.queue)
	api.Handle(`/playlists(?:/all)?`, func(w http.ResponseWriter, r *plexapi.Request) error {
		return plexapi.Send(w, r.Request, list([]Metadata{}))
	})
}

var queueKeys = []*regexp.Regexp{
	regexp.MustCompile(`(?i)/library/metadata/([0-9a-f]{32}|[0-9]+)`),
	regexp.MustCompile(`(?i)metadata/([0-9a-f]{32}|[0-9]+)`),
}

// keyInURI finds the rating key named by a URI, which is encoded a second time; "" if there is none.
func keyInURI(uri string) (string, error) {
	decoded, err := server.Decode(uri)
	if err != nil {
		return "", err
	}
	for _, pattern := range queueKeys {
		if m := pattern.FindStringSubmatch(decoded); m != nil {
			return m[1], nil
		}
	}
	return "", nil
}

// queueContents is the rating keys to play for an item, and which of them to start at.
func (l *Library) queueContents(r *plexapi.Request, item jellyfin.Item) ([]string, string, error) {
	ctx := r.Context()
	keyOf := func(id string) string { return strconv.Itoa(l.store.RatingKey(id)) }
	keysOf := func(items []jellyfin.Item) []string {
		keys := make([]string, len(items))
		for i, item := range items {
			keys[i] = keyOf(item.ID)
		}
		return keys
	}
	selected := keyOf(item.ID)
	var keys []string

	switch {
	case item.Type == "Series":
		episodes, err := l.jellyfin.Episodes(ctx, item.ID, "")
		if err != nil {
			return nil, "", err
		}
		if len(episodes) > 0 {
			keys = keysOf(episodes)
			next, err := l.jellyfin.NextUp(ctx, "", item.ID, 1)
			if err != nil {
				return nil, "", err
			}
			if len(next) > 0 {
				selected = keyOf(next[0].ID)
			} else {
				selected = keys[0]
			}
		}
	case item.Type == "Season":
		episodes, err := l.jellyfin.Episodes(ctx, cmp.Or(item.SeriesID, item.ParentID, item.ID), item.ID)
		if err != nil {
			return nil, "", err
		}
		if keys = keysOf(episodes); len(keys) > 0 {
			selected = keys[0]
		}
	case item.Type == "Episode" && item.SeriesID != "":
		// The surrounding episodes, so that the next one plays by itself.
		if episodes, err := l.jellyfin.Episodes(ctx, item.SeriesID, ""); err == nil {
			all := keysOf(episodes)
			if i := slices.Index(all, selected); i >= 0 {
				keys = all[max(0, i-2):min(len(all), i+30)]
			}
		}
	}
	if len(keys) == 0 {
		keys = []string{selected}
	}
	return keys, selected, nil
}

func (l *Library) createQueue(w http.ResponseWriter, r *plexapi.Request) error {
	if r.Method != http.MethodPost {
		return plexapi.Send(w, r.Request, MediaList{})
	}
	uri, direct := r.Query.Get("uri"), r.Query.Get("key")
	key, err := keyInURI(uri)
	if err == nil && key == "" {
		key, err = keyInURI(direct)
	}
	if err != nil {
		return err
	}
	key = cmp.Or(key, strings.TrimSpace(strings.TrimPrefix(direct, "/library/metadata/")))
	if key == "" {
		return status(w, http.StatusBadRequest, "Missing uri or key parameter")
	}
	id, ok := l.store.JellyfinID(key)
	if !ok {
		return notFound(w, "PlayQueue item not found")
	}
	// Looked up as the user, which is the access check.
	item, err := l.jellyfin.Item(r.Context(), id)
	if err != nil {
		return err
	}
	keys, selected, err := l.queueContents(r, item)
	if err != nil {
		return err
	}

	queue := playQueue{sourceURI: uri, version: 1, shuffled: r.Query.Get("shuffle") == "1"}
	if queue.sourceURI == "" || len(queue.sourceURI) > maxSourceURI {
		queue.sourceURI = "library://" + l.store.State().MachineIdentifier + "/item/" +
			encodeComponent("/library/metadata/"+key)
	}
	if queue.shuffled && len(keys) > 1 {
		// The selected item first, the rest in any order.
		first := max(0, slices.Index(keys, selected))
		keys[0], keys[first] = keys[first], keys[0]
		rest := keys[1:]
		rand.Shuffle(len(rest), func(i, j int) { rest[i], rest[j] = rest[j], rest[i] })
	}
	queue.selected = max(0, slices.Index(keys, selected))
	for _, k := range keys {
		queue.items = append(queue.items, queueEntry{ratingKey: k})
	}
	return l.sendQueue(w, r, l.queues.add(queue))
}

// queue reads a queue, after shuffling or unshuffling it if asked. Only the flag changes.
func (l *Library) queue(w http.ResponseWriter, r *plexapi.Request) error {
	var change func(*playQueue)
	if action := r.Match[2]; action == "shuffle" || action == "unshuffle" {
		change = func(q *playQueue) {
			q.shuffled = action == "shuffle"
			q.version++
		}
	}
	queue, ok := l.queues.change(r.Match[1], change)
	if !ok {
		return notFound(w, "PlayQueue not found")
	}
	return l.sendQueue(w, r, queue)
}

func (l *Library) sendQueue(w http.ResponseWriter, r *plexapi.Request, queue playQueue) error {
	items := []Metadata{}
	for _, entry := range queue.items {
		id, ok := l.store.JellyfinID(entry.ratingKey)
		if !ok {
			continue
		}
		item, err := l.jellyfin.Item(r.Context(), id)
		var mapped []Metadata
		if err == nil {
			mapped, err = l.mapEach(r, []jellyfin.Item{item})
		}
		if err != nil {
			l.log.Debug("Skipping queue item", "ratingKey", entry.ratingKey, "err", err)
			continue
		}
		mapped[0].PlayQueueItemID = entry.id
		items = append(items, mapped[0])
	}
	selected := queue.items[queue.selected]
	return plexapi.Send(w, r.Request, playQueueList{
		MediaList: list(items), ID: queue.id, SelectedItemID: selected.id, SelectedOffset: queue.selected,
		SelectedMetadata: selected.ratingKey, Shuffled: plexapi.Flag(queue.shuffled), SourceURI: queue.sourceURI,
		TotalCount: len(queue.items), Version: queue.version,
	})
}
