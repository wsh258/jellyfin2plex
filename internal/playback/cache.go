package playback

import (
	"container/list"
	"context"
	"sync"
	"time"
)

const (
	// segmentCacheBytes bounds the segments held, over all sessions together.
	segmentCacheBytes = 64 << 20
	segmentTTL        = 45 * time.Second
	// segmentTimeout bounds one fetch; Jellyfin answers only once it has transcoded that far.
	segmentTimeout = 2 * time.Minute
)

type segmentKey struct {
	stream *dashStream
	index  int // initIndex for the init segment
}

const initIndex = -1

type cached struct {
	key    segmentKey
	data   []byte
	expiry *time.Timer
}

// flight is a fetch in progress, which any number of requests may be waiting for.
type flight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiting int
	data    []byte
	err     error
}

// segmentCache holds the segments last fetched from Jellyfin, and shares the fetching of them.
type segmentCache struct {
	limit int

	mu      sync.Mutex
	bytes   int
	order   *list.List // of *cached, least recently used first
	entries map[segmentKey]*list.Element
	flights map[segmentKey]*flight
}

func newSegmentCache(limit int) *segmentCache {
	return &segmentCache{limit: limit, order: list.New(),
		entries: map[segmentKey]*list.Element{}, flights: map[segmentKey]*flight{}}
}

func (c *segmentCache) remove(e *list.Element) {
	entry := c.order.Remove(e).(*cached)
	entry.expiry.Stop()
	delete(c.entries, entry.key)
	c.bytes -= len(entry.data)
}

// get returns a segment from the cache or from fetch. A fetch is shared by all who ask while it runs,
// and is given up when none of them still waits or the stream ends.
func (c *segmentCache) get(ctx context.Context, key segmentKey,
	fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	c.mu.Lock()
	if e := c.entries[key]; e != nil {
		c.order.MoveToBack(e)
		c.mu.Unlock()
		return e.Value.(*cached).data, nil
	}
	f := c.flights[key]
	if f == nil {
		shared, cancel := context.WithTimeout(key.stream.ctx, segmentTimeout)
		f = &flight{done: make(chan struct{}), cancel: cancel}
		c.flights[key] = f
		go func() {
			defer cancel()
			f.data, f.err = fetch(shared)
			c.mu.Lock()
			if c.flights[key] == f {
				delete(c.flights, key)
			}
			// The stream is cancelled before it is dropped, so nothing of an ended one is kept.
			if f.err == nil && key.stream.ctx.Err() == nil {
				c.put(key, f.data)
			}
			c.mu.Unlock()
			close(f.done)
		}()
	}
	f.waiting++
	c.mu.Unlock()

	select {
	case <-f.done:
		return f.data, f.err
	case <-ctx.Done():
		c.mu.Lock()
		if f.waiting--; f.waiting == 0 {
			f.cancel()
			if c.flights[key] == f {
				delete(c.flights, key)
			}
		}
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}

// put keeps a segment, making room by forgetting the least recently used. The caller holds mu.
func (c *segmentCache) put(key segmentKey, data []byte) {
	if e := c.entries[key]; e != nil {
		c.remove(e)
	}
	if len(data) > c.limit {
		return
	}
	for c.bytes+len(data) > c.limit {
		c.remove(c.order.Front())
	}
	entry := &cached{key: key, data: data}
	e := c.order.PushBack(entry)
	c.entries[key] = e
	c.bytes += len(data)
	// Freed when it expires, as a player which is paused or gone keeps its session for much longer.
	entry.expiry = time.AfterFunc(segmentTTL, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.entries[key] == e {
			c.remove(e)
		}
	})
}

// drop forgets what is held for a stream.
func (c *segmentCache) drop(stream *dashStream) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for key, e := range c.entries {
		if key.stream == stream {
			c.remove(e)
		}
	}
}
