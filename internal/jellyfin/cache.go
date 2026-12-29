package jellyfin

import (
	"container/list"
	"strings"
	"sync"
	"time"
)

const (
	cacheMaxEntries = 500
	cacheMaxBytes   = 32 << 20
	// How long an item ID seen in a user-scoped response counts as visible without asking again.
	visibleTTL        = 10 * time.Minute
	visibleMaxEntries = 20_000
)

type cacheEntry struct {
	expires time.Time
	body    []byte
}

// responses holds answers for a short while, within a limit on their total size.
type responses struct {
	mu      sync.Mutex
	entries map[string]cacheEntry
	bytes   int
}

func (c *responses) get(key string, now time.Time) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok || now.After(entry.expires) {
		c.drop(key)
		return nil, false
	}
	return entry.body, true
}

func (c *responses) put(key string, body []byte, now time.Time, ttl time.Duration) {
	if len(body) > cacheMaxBytes/4 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = map[string]cacheEntry{}
	}
	c.drop(key)
	full := func() bool { return len(c.entries) >= cacheMaxEntries || c.bytes+len(body) > cacheMaxBytes }
	if full() {
		for k, e := range c.entries {
			if now.After(e.expires) {
				c.drop(k)
			}
		}
	}
	for k := range c.entries {
		if !full() {
			break
		}
		c.drop(k)
	}
	c.entries[key] = cacheEntry{now.Add(ttl), body}
	c.bytes += len(body)
}

// drop needs the lock.
func (c *responses) drop(key string) {
	c.bytes -= len(c.entries[key].body)
	delete(c.entries, key)
}

func (c *responses) invalidate(prefixes []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for key := range c.entries {
		for _, prefix := range prefixes {
			if strings.HasPrefix(key, prefix) {
				c.drop(key)
				break
			}
		}
	}
}

type sighting struct {
	id    string
	until time.Time
}

// sightings are the items the user has recently been shown, oldest first.
type sightings struct {
	mu    sync.Mutex
	order list.List
	byID  map[string]*list.Element
}

func (s *sightings) add(id string, now time.Time) {
	if id == "" {
		return
	}
	id = strings.ToLower(id)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.byID == nil {
		s.byID = map[string]*list.Element{}
	}
	if element, ok := s.byID[id]; ok {
		element.Value = sighting{id, now.Add(visibleTTL)}
		s.order.MoveToBack(element)
		return
	}
	s.byID[id] = s.order.PushBack(sighting{id, now.Add(visibleTTL)})
	if s.order.Len() > visibleMaxEntries {
		delete(s.byID, s.order.Remove(s.order.Front()).(sighting).id)
	}
}

func (s *sightings) has(id string, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	element, ok := s.byID[strings.ToLower(id)]
	return ok && now.Before(element.Value.(sighting).until)
}

func (s *sightings) clear() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order.Init()
	clear(s.byID)
}
