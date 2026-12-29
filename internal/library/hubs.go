package library

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const (
	searchTypes    = "Movie,Series,Episode"
	maxSearchLimit = 500
)

func (l *Library) registerHubs(api *plexapi.API) {
	api.Handle(`/hubs(?:/promoted|/home/recentlyAdded)?`, l.homeHubs)
	api.Handle(`/hubs/(?:continueWatching|home/onDeck)`, l.continueHub)
	api.Handle(`/hubs/(?:continueWatching/items|home/continueWatching)`, l.continueItems)
	api.Handle(`/hubs/sections/([0-9]+)/continueWatching/items`, l.continueItems)
	api.Handle(`/hubs/sections/([0-9]+)(?:/promoted)?`, l.sectionHubs)
	api.Handle(`/hubs/search(?:/voice)?`, l.hubSearch)
	api.Handle(`/(?:library/)?search`, l.search)
}

// watching is what was left unfinished, followed by the next episodes, of one library if parentID is
// given.
func (l *Library) watching(r *plexapi.Request, parentID string, limit int) ([]Metadata, error) {
	resume, err := l.jellyfin.Resume(r.Context(), parentID, limit)
	if err != nil {
		return nil, err
	}
	next, err := l.jellyfin.NextUp(r.Context(), parentID, "", limit)
	if err != nil {
		return nil, err
	}
	items := distinct(append(resume, next...))
	return l.mapEach(r, items[:min(limit, len(items))])
}

func hubList(hubs []Hub) MediaList {
	return MediaList{Size: len(hubs), Identifier: plexapi.LibraryIdentifier, Hub: hubs}
}

// row fills in the items of a hub.
func row(hub Hub, items []Metadata) Hub {
	hub.Size, hub.Metadata = len(items), items
	return hub
}

func continueRow(key string, items []Metadata) Hub {
	return row(Hub{
		HubKey: "/hubs/continueWatching", Key: key, Title: "Continue Watching", Type: "mixed",
		HubIdentifier: "home.continue", Context: "hub.home.continue", Style: "hero", Promoted: true,
	}, items)
}

func (l *Library) homeHubs(w http.ResponseWriter, r *plexapi.Request) error {
	sections, err := l.Refresh(r.Context(), false)
	if err != nil {
		return err
	}
	hubs := []Hub{}
	watching, err := l.watching(r, "", 20)
	if err != nil {
		return err
	}
	if len(watching) > 0 {
		hubs = append(hubs, continueRow("/hubs/home/continueWatching", watching))
	}
	for i := range sections {
		sec := &sections[i]
		items, err := l.latest(r, sec, 16)
		if err != nil {
			return err
		}
		if len(items) == 0 {
			continue
		}
		id := strconv.Itoa(sec.ID)
		kind := "movie"
		if sec.Type == store.Show {
			kind = "episode"
		}
		hubs = append(hubs, row(Hub{
			Key: "/library/sections/" + id + "/recentlyAdded", Title: "Recently Added - " + sec.Title,
			Type: kind, HubIdentifier: "home.recentlyadded." + id, Context: "hub.home.recentlyadded",
			More: len(items) >= 16, Promoted: true,
		}, l.mapAll(items, sec, optionsFor(r))))
	}
	body := hubList(hubs)
	body.AllowSync = new(plexapi.Flag(false))
	return plexapi.Send(w, r.Request, body)
}

func (l *Library) continueHub(w http.ResponseWriter, r *plexapi.Request) error {
	items, err := l.watching(r, "", 20)
	if err != nil {
		return err
	}
	hubs := []Hub{}
	if len(items) > 0 {
		hubs = append(hubs, continueRow("/hubs/continueWatching/items", items))
	}
	return plexapi.Send(w, r.Request, hubList(hubs))
}

// continueItems is for every library, or for the section captured by the route. An unknown section
// means every library.
func (l *Library) continueItems(w http.ResponseWriter, r *plexapi.Request) error {
	parentID := ""
	if len(r.Match) > 1 {
		sec, err := l.section(r, r.Match[1])
		if err != nil {
			return err
		}
		if sec != nil {
			parentID = sec.LibraryID
		}
	}
	items, err := l.watching(r, parentID, 20)
	if err != nil {
		return err
	}
	return plexapi.Send(w, r.Request, list(items))
}

func (l *Library) sectionHubs(w http.ResponseWriter, r *plexapi.Request) error {
	sec, err := l.section(r, r.Match[1])
	if err != nil {
		return err
	}
	if sec == nil {
		return plexapi.Send(w, r.Request, MediaList{Identifier: plexapi.LibraryIdentifier})
	}
	id := strconv.Itoa(sec.ID)
	base, kind := "/library/sections/"+id, "movie"
	if sec.Type == store.Show {
		kind = "episode"
	}
	hubs := []Hub{}

	watching, err := l.watching(r, sec.LibraryID, 16)
	if err != nil {
		return err
	}
	if len(watching) > 0 {
		hubs = append(hubs, row(Hub{
			Key: base + "/onDeck", Title: "Continue Watching", Type: kind,
			HubIdentifier: string(sec.Type) + ".inprogress." + id, Context: "hub.inprogress", Promoted: true,
		}, watching))
	}

	latest, err := l.latest(r, sec, 20)
	if err != nil {
		return err
	}
	if len(latest) > 0 {
		hubs = append(hubs, row(Hub{
			Key: base + "/recentlyAdded", Title: "Recently Added", Type: kind,
			HubIdentifier: string(sec.Type) + ".recentlyadded." + id, Context: "hub.recentlyadded",
			More: len(latest) >= 20, Promoted: true,
		}, l.mapAll(latest, sec, optionsFor(r))))
	}

	top, err := l.jellyfin.List(r.Context(), jellyfin.Query{
		ParentID: sec.LibraryID, IncludeItemTypes: defaultType(sec), Limit: 16,
		SortBy: "CommunityRating,SortName", SortOrder: "Descending",
	})
	if err != nil {
		return err
	}
	if len(top.Items) > 0 {
		hubs = append(hubs, row(Hub{
			Key: base + "/all?sort=audienceRating:desc", Title: "Top Rated", Type: string(sec.Type),
			HubIdentifier: string(sec.Type) + ".toprated." + id, Context: "hub.toprated",
			More: len(top.Items) >= 16,
		}, l.mapAll(top.Items, sec, optionsFor(r))))
	}

	body := hubList(hubs)
	body.in(sec)
	return plexapi.Send(w, r.Request, body)
}

// searchParams reads the search term and the number of results wanted.
func searchParams(r *plexapi.Request) (string, int) {
	limit, err := strconv.Atoi(r.Query.Get("limit"))
	if err != nil || limit <= 0 {
		limit = 20
	}
	return strings.TrimSpace(r.Query.Get("query")), min(limit, maxSearchLimit)
}

// find searches every library the user has. A search which fails finds nothing.
func (l *Library) find(r *plexapi.Request, term string, limit int) []jellyfin.Item {
	res, err := l.jellyfin.List(r.Context(), jellyfin.Query{
		SearchTerm: term, IncludeItemTypes: searchTypes, Limit: limit,
	})
	if err != nil {
		l.log.Debug("Search failed", "err", err)
	}
	return res.Items
}

func (l *Library) hubSearch(w http.ResponseWriter, r *plexapi.Request) error {
	term, limit := searchParams(r)
	if term == "" {
		return plexapi.Send(w, r.Request, hubList([]Hub{}))
	}
	items, err := l.mapEach(r, l.find(r, term, limit*2))
	if err != nil {
		return err
	}
	hubs := []Hub{
		{Title: "Movies", Type: "movie", HubIdentifier: "movie"},
		{Title: "TV Shows", Type: "show", HubIdentifier: "show"},
		{Title: "Episodes", Type: "episode", HubIdentifier: "episode"},
	}
	for i := range hubs {
		found := []Metadata{}
		for _, item := range items {
			if item.Type == hubs[i].Type && len(found) < limit {
				found = append(found, item)
			}
		}
		hubs[i] = row(hubs[i], found)
	}
	return plexapi.Send(w, r.Request, hubList(hubs))
}

func (l *Library) search(w http.ResponseWriter, r *plexapi.Request) error {
	term, limit := searchParams(r)
	var items []jellyfin.Item
	if term != "" {
		items = l.find(r, term, limit)
	}
	found, err := l.mapEach(r, items)
	if err != nil {
		return err
	}
	return plexapi.Send(w, r.Request, list(found))
}
