// Package library offers the Jellyfin libraries of the mapped user as Plex library sections.
package library

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const sectionsTTL = time.Minute

// Library serves the sections and their items.
type Library struct {
	jellyfin *jellyfin.Client
	store    *store.Store
	log      *slog.Logger

	mu          sync.Mutex
	refreshed   time.Time
	discovering *discovery

	queues playQueues
}

type discovery struct {
	done     chan struct{}
	sections []store.Section
	err      error
}

// New returns a Library.
func New(client *jellyfin.Client, st *store.Store, log *slog.Logger) *Library {
	return &Library{jellyfin: client, store: st, log: log}
}

// Connect looks at Jellyfin once, to report a bad setting at start. Requests retry what fails.
func (l *Library) Connect(ctx context.Context) {
	info, err := l.jellyfin.SystemInfo(ctx)
	var sections []store.Section
	if err == nil {
		sections, err = l.Refresh(ctx, true)
	}
	if err != nil {
		l.log.Error("Initial Jellyfin connection failed (will retry on incoming requests)", "err", err)
		return
	}
	titles := make([]string, len(sections))
	for i, s := range sections {
		titles[i] = s.Title + " (" + string(s.Type) + ")"
	}
	l.log.Info("Connected to Jellyfin", "serverName", info.ServerName, "version", info.Version, "sections", titles)
}

// Refresh returns the sections, asking Jellyfin again if forced or if they are old. Callers share a
// discovery which is under way.
func (l *Library) Refresh(ctx context.Context, force bool) ([]store.Section, error) {
	l.mu.Lock()
	if !force && time.Since(l.refreshed) < sectionsTTL {
		if sections := l.store.Sections(); len(sections) > 0 {
			l.mu.Unlock()
			return sections, nil
		}
	}
	d := l.discovering
	if d == nil {
		d = &discovery{done: make(chan struct{})}
		l.discovering = d
		l.mu.Unlock()
		d.sections, d.err = l.discover(ctx)
		l.mu.Lock()
		if d.err == nil {
			l.refreshed = time.Now()
		}
		l.discovering = nil
		close(d.done)
	}
	l.mu.Unlock()
	select {
	case <-d.done:
		return slices.Clone(d.sections), d.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Sections is what gets published about the server: the last known if Jellyfin cannot be asked.
func (l *Library) Sections(ctx context.Context) []store.Section {
	sections, err := l.Refresh(ctx, false)
	if err != nil {
		l.log.Warn("Failed to read the libraries from Jellyfin", "err", err)
		return l.store.Sections()
	}
	return sections
}

func (l *Library) discover(ctx context.Context) ([]store.Section, error) {
	views, err := l.jellyfin.Views(ctx)
	if err != nil {
		return nil, err
	}
	var found []store.SectionSpec
	for _, view := range views {
		add := func(kind store.SectionType, suffix string, split bool) {
			found = append(found, store.SectionSpec{
				LibraryID: view.ID, Type: kind, Title: view.Name + suffix, SourceName: view.Name, IsSplit: split,
			})
		}
		switch strings.ToLower(view.CollectionType) {
		case "movies":
			add(store.Movie, "", false)
		case "tvshows":
			add(store.Show, "", false)
		case "music", "books", "playlists", "boxsets", "livetv":
		default: // a mixed library, which Plex has no notion of
			movies, err := l.jellyfin.Count(ctx, view.ID, "Movie")
			if err != nil {
				return nil, err
			}
			series, err := l.jellyfin.Count(ctx, view.ID, "Series")
			if err != nil {
				return nil, err
			}
			switch {
			case series > 0 && movies > 0:
				add(store.Show, " (TV Shows)", true)
				add(store.Movie, " (Movies)", true)
			case series > 0:
				add(store.Show, "", false)
			case movies > 0:
				add(store.Movie, "", false)
			}
		}
	}
	return l.store.SyncSections(found)
}

// sectionFor finds the section an item belongs to, or nil if there are none.
func (l *Library) sectionFor(ctx context.Context, item jellyfin.Item) (*store.Section, error) {
	sections, err := l.Refresh(ctx, false)
	if err != nil {
		return nil, err
	}
	kind := store.Show
	if item.Type == "Movie" {
		kind = store.Movie
	}
	match := func(libraryID string) *store.Section {
		for _, s := range sections {
			if s.Type == kind && strings.EqualFold(s.LibraryID, libraryID) {
				return &s
			}
		}
		return nil
	}
	if s := match(item.ParentID); s != nil {
		return s, nil
	}
	ancestors, _ := l.jellyfin.Ancestors(ctx, item.ID) // the fallback serves
	for _, a := range ancestors {
		if s := match(a.ID); s != nil {
			return s, nil
		}
	}
	if i := slices.IndexFunc(sections, func(s store.Section) bool { return s.Type == kind }); i >= 0 {
		return &sections[i], nil
	}
	if len(sections) > 0 {
		return &sections[0], nil
	}
	return nil, nil
}
