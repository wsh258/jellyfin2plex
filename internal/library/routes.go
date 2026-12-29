package library

import (
	"cmp"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

// Register adds the library routes.
func (l *Library) Register(api *plexapi.API) {
	api.Handle(`/library/sections`, l.sections)
	api.Handle(`/library/sections/([0-9]+)`, l.sectionDetail)
	api.Handle(`/library/sections/([0-9]+)/((?i:thumb|art|composite))(?:/[0-9]+)?`, l.sectionArtwork)
	api.Handle(`/library/sections/[0-9]+/refresh`, l.refresh)
	api.Handle(`/library/sections/([0-9]+)/([^/]+)(?:/([^/]+))?`, l.sectionItems)
	api.Handle(`/library/(?:recentlyAdded|collections|all)`, l.recentlyAdded)
	api.Handle(`/library/onDeck`, l.onDeck)
	api.Handle(`/library/metadata/([^/]+)/children`, l.children)
	api.Handle(`/library/metadata/([^/]+)/allLeaves`, l.allLeaves)
	api.Handle(`/library/metadata/([^/]+)/(?:related|extras|extras/all)`, l.related)
	api.Handle(`/library/metadata/([^/]+)/((?i:thumb|art|poster|banner|clearLogo|logo|background|composite|squareArt))(?:/[^/]+)?`, l.image)
	api.Handle(`/library/metadata/([^/]+)`, l.metadata)
	api.Handle(`/hubs/metadata/([^/]+)(?:/(?:related|postplay))?`, l.related)
	api.Handle(`/photo/:/transcode`, l.photo)
	l.registerHubs(api)
	l.registerQueues(api)
}

func notFound(w http.ResponseWriter, message string) error {
	return status(w, http.StatusNotFound, message)
}

func status(w http.ResponseWriter, code int, message string) error {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(code)
	io.WriteString(w, message)
	return nil
}

// list is a container of the given items.
func list(items []Metadata) MediaList {
	return MediaList{Size: len(items), Identifier: plexapi.LibraryIdentifier, Metadata: items}
}

func (l *MediaList) in(section *store.Section) {
	if section != nil {
		l.LibrarySectionID, l.LibrarySectionTitle, l.LibrarySectionUUID = section.ID, section.Title, section.UUID
	}
}

func (l *Library) mapAll(items []jellyfin.Item, section *store.Section, o MapOptions) []Metadata {
	o.Full = true
	out := make([]Metadata, len(items))
	for i, item := range items {
		out[i] = l.Map(item, section, o)
	}
	return out
}

// mapEach maps items from anywhere, each with its own section.
func (l *Library) mapEach(r *plexapi.Request, items []jellyfin.Item) ([]Metadata, error) {
	out := make([]Metadata, len(items))
	for i, item := range items {
		section, err := l.SectionFor(r.Context(), item)
		if err != nil {
			return nil, err
		}
		out[i] = l.Map(item, section, optionsFor(r))
	}
	return out, nil
}

func distinct(items []jellyfin.Item) []jellyfin.Item {
	seen := map[string]bool{}
	return slices.DeleteFunc(items, func(i jellyfin.Item) bool {
		had := seen[i.ID]
		seen[i.ID] = true
		return had
	})
}

// section returns the section of the ID, or nil if there is none.
func (l *Library) section(r *plexapi.Request, id string) (*store.Section, error) {
	sections, err := l.Refresh(r.Context(), false)
	if err != nil {
		return nil, err
	}
	n, err := strconv.Atoi(id)
	for _, s := range sections {
		if err == nil && s.ID == n {
			return &s, nil
		}
	}
	return nil, nil
}

func (l *Library) sections(w http.ResponseWriter, r *plexapi.Request) error {
	sections, err := l.Refresh(r.Context(), false)
	if err != nil {
		return err
	}
	now := time.Now().Unix()
	body := sectionList{Size: len(sections), Title1: "Plex Library", Directory: []sectionEntry{}}
	for _, s := range sections {
		id := strconv.Itoa(s.ID)
		agent, scanner := "tv.plex.agents.movie", "Plex Movie"
		if s.Type == store.Show {
			agent, scanner = "tv.plex.agents.series", "Plex TV Series"
		}
		base := "/library/sections/" + id
		body.Directory = append(body.Directory, sectionEntry{
			Art: base + "/art", Composite: base + "/composite/" + strconv.FormatInt(now, 10), Filters: true,
			Thumb: base + "/thumb", Key: id, Type: string(s.Type), Title: s.Title, Agent: agent, Scanner: scanner,
			Language: "en-US", UUID: s.UUID, UpdatedAt: now, CreatedAt: now, ScannedAt: now, Content: true,
			Directory: true, ContentChangedAt: now,
			Location: []location{{ID: s.ID, Path: "/jellyfin/" + s.LibraryID}},
		})
	}
	return plexapi.Send(w, r.Request, body)
}

func (l *Library) sectionDetail(w http.ResponseWriter, r *plexapi.Request) error {
	sec, err := l.section(r, r.Match[1])
	if err != nil {
		return err
	}
	if sec == nil {
		return notFound(w, "Section not found")
	}
	entries := []directory{
		{Key: "all", Title: "All"},
		{Key: "unwatched", Title: "Unwatched"},
		{Key: "newest", Title: "Recently Released"},
		{Key: "recentlyAdded", Title: "Recently Added"},
		{Key: "recentlyViewed", Title: "Recently Viewed"},
		{Key: "onDeck", Title: "On Deck"},
		{Key: "genre", Secondary: true, Title: "By Genre"},
		{Key: "year", Secondary: true, Title: "By Year"},
		{Key: "firstCharacter", Secondary: true, Title: "By First Letter"},
		{Key: "collections", Title: "Collections"},
	}
	base := "/library/sections/" + strconv.Itoa(sec.ID)
	return plexapi.Send(w, r.Request, directoryList{
		Size: len(entries), AllowSync: new(plexapi.Flag(false)), Art: base + "/art",
		Identifier: plexapi.LibraryIdentifier, LibrarySectionID: sec.ID, Thumb: base + "/thumb",
		Title1: sec.Title, ViewGroup: "secondary", Directory: entries,
	})
}

func (l *Library) refresh(w http.ResponseWriter, r *plexapi.Request) error {
	l.jellyfin.Invalidate()
	if _, err := l.Refresh(r.Context(), true); err != nil {
		return err
	}
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(http.StatusOK)
	return nil
}

var sorts = []directory{
	{Title: "Title", Key: "titleSort", DefaultDirection: "asc", Active: true},
	{Title: "Year", Key: "year", DefaultDirection: "desc"},
	{Title: "Release Date", Key: "originallyAvailableAt", DefaultDirection: "desc"},
	{Title: "Rating", Key: "audienceRating", DefaultDirection: "desc"},
	{Title: "Date Added", Key: "addedAt", DefaultDirection: "desc"},
	{Title: "Date Viewed", Key: "lastViewedAt", DefaultDirection: "desc"},
}

// sortOf translates Plex's "field:direction".
func sortOf(raw string) (by, order string) {
	if raw == "" {
		return "SortName", "Ascending"
	}
	parts := strings.Split(raw, ":")
	direction := ""
	if len(parts) > 1 {
		direction = parts[1]
	}
	order = "Ascending"
	if direction == "desc" {
		order = "Descending"
	}
	newestFirst := order
	if direction == "" {
		newestFirst = "Descending"
	}
	switch parts[0] {
	case "addedAt":
		return "DateCreated,SortName", newestFirst
	case "originallyAvailableAt", "year":
		return "PremiereDate,SortName", newestFirst
	case "rating", "audienceRating":
		return "CommunityRating,SortName", newestFirst
	case "lastViewedAt":
		return "DatePlayed,SortName", newestFirst
	case "duration":
		return "Runtime,SortName", order
	case "random":
		return "Random", "Ascending"
	}
	return "SortName", order
}

func defaultType(s *store.Section) string {
	if s.Type == store.Show {
		return "Series"
	}
	return "Movie"
}

// latest is what was most recently added to a section.
func (l *Library) latest(r *plexapi.Request, sec *store.Section, limit int) ([]jellyfin.Item, error) {
	types, single := "Movie", "Movie"
	if sec.Type == store.Show {
		types, single = "Series,Episode", "Episode"
	}
	if items, err := l.jellyfin.Latest(r.Context(), sec.LibraryID, types, limit); err == nil && len(items) > 0 {
		return items, nil
	}
	res, err := l.jellyfin.List(r.Context(), jellyfin.Query{
		ParentID: sec.LibraryID, IncludeItemTypes: single, SortBy: "DateCreated,SortName",
		SortOrder: "Descending", Limit: limit,
	})
	return res.Items, err
}

func (l *Library) sectionItems(w http.ResponseWriter, r *plexapi.Request) error {
	sec, err := l.section(r, r.Match[1])
	if err != nil {
		return err
	}
	if sec == nil {
		return notFound(w, "Section not found")
	}
	sub := r.Match[2]
	subKey, err := server.Decode(r.Match[3])
	if err != nil {
		return err
	}
	ctx := r.Context()
	base := "/library/sections/" + strconv.Itoa(sec.ID)
	values := func(entries []directory) error {
		return plexapi.Send(w, r.Request, directoryList{
			Size: len(entries), Identifier: plexapi.LibraryIdentifier, LibrarySectionID: sec.ID,
			LibrarySectionTitle: sec.Title, ViewGroup: "secondary", Directory: entries,
		})
	}

	switch {
	case sub == "sorts":
		return plexapi.Send(w, r.Request, directoryList{Size: len(sorts), Directory: sorts})
	case sub == "filters":
		filters := []directory{
			{Filter: "genre", FilterType: "string", Key: base + "/genre", Title: "Genre", Type: "filter"},
			{Filter: "year", FilterType: "integer", Key: base + "/year", Title: "Year", Type: "filter"},
			{Filter: "unwatched", FilterType: "boolean", Key: base + "/all?unwatched=1", Title: "Unwatched", Type: "filter"},
		}
		return plexapi.Send(w, r.Request, directoryList{Size: len(filters), Directory: filters})
	case sub == "prefs":
		return plexapi.Send(w, r.Request, noSettings{Setting: []struct{}{}})
	case sub == "collections" || sub == "collection" || sub == "categories":
		body := list(nil)
		body.in(sec)
		return plexapi.Send(w, r.Request, body)
	case sub == "genre" && subKey == "":
		genres, err := l.jellyfin.Genres(ctx, sec.LibraryID, defaultType(sec))
		if err != nil {
			return err
		}
		entries := []directory{}
		for _, g := range genres {
			name := encodeComponent(g.Name)
			entries = append(entries, directory{FastKey: base + "/all?genre=" + name, Key: name, Title: g.Name})
		}
		return values(entries)
	case sub == "year" && subKey == "":
		all, err := l.jellyfin.List(ctx, jellyfin.Query{
			ParentID: sec.LibraryID, IncludeItemTypes: defaultType(sec), Limit: 1000,
		})
		if err != nil {
			return err
		}
		var years []int
		for _, item := range all.Items {
			if item.ProductionYear != 0 {
				years = append(years, item.ProductionYear)
			}
		}
		slices.Sort(years)
		years = slices.Compact(years)
		slices.Reverse(years)
		entries := []directory{}
		for _, y := range years {
			year := strconv.Itoa(y)
			entries = append(entries, directory{FastKey: base + "/all?year=" + year, Key: year, Title: year})
		}
		return values(entries)
	case sub == "firstCharacter" && subKey == "":
		var entries []directory
		for _, c := range "#ABCDEFGHIJKLMNOPQRSTUVWXYZ" {
			letter := encodeComponent(string(c))
			entries = append(entries, directory{FastKey: base + "/all?nameStartsWith=" + letter, Key: letter, Title: string(c)})
		}
		return plexapi.Send(w, r.Request, directoryList{
			Size: len(entries), Identifier: plexapi.LibraryIdentifier, LibrarySectionID: sec.ID,
			ViewGroup: "secondary", Directory: entries,
		})
	case sub == "onDeck":
		items, err := l.jellyfin.Resume(ctx, sec.LibraryID, 20)
		if err != nil {
			return err
		}
		if sec.Type == store.Show {
			next, err := l.jellyfin.NextUp(ctx, sec.LibraryID, "", 20)
			if err != nil {
				return err
			}
			items = append(items, next...)
		}
		body := list(l.mapAll(distinct(items), sec, optionsFor(r)))
		body.in(sec)
		return plexapi.Send(w, r.Request, body)
	case sub == "recentlyAdded" || sub == "newest":
		items, err := l.latest(r, sec, cmp.Or(r.ContainerSize, 40))
		if err != nil {
			return err
		}
		body := list(l.mapAll(items, sec, optionsFor(r)))
		body.in(sec)
		body.TotalSize = new(body.Size)
		return plexapi.Send(w, r.Request, body)
	}

	// all, allLeaves, unwatched, recentlyViewed, genre/{g} and year/{y}
	param := r.Query.Get
	types := defaultType(sec)
	switch kind := param("type"); {
	case sub == "allLeaves" || kind == "4":
		types = "Episode"
	case kind == "3":
		types = "Season"
	case kind == "1":
		types = "Movie"
	case kind == "2":
		types = "Series"
	}
	query := jellyfin.Query{
		ParentID: sec.LibraryID, IncludeItemTypes: types, Start: new(r.ContainerStart), Limit: r.ContainerSize,
		Genres: param("genre"), Years: param("year"), NameStartsWith: param("nameStartsWith"),
		SearchTerm: cmp.Or(param("title"), param("query")),
	}
	query.SortBy, query.SortOrder = sortOf(param("sort"))
	if sub == "unwatched" || param("unwatched") == "1" {
		query.Unplayed = true
	} else if sub == "recentlyViewed" || sub == "recentlyViewedShows" {
		query.SortBy, query.SortOrder, query.Filters = "DatePlayed,SortName", "Descending", "IsPlayed"
	}
	if subKey != "" {
		switch sub {
		case "genre":
			query.Genres = subKey
		case "year":
			query.Years = subKey
		case "firstCharacter":
			query.NameStartsWith = subKey
		}
	}

	res, err := l.jellyfin.List(ctx, query)
	if err != nil {
		return err
	}
	body := list(l.mapAll(res.Items, sec, optionsFor(r)))
	body.in(sec)
	body.TotalSize = new(value(res.TotalRecordCount, body.Size))
	body.Offset = new(r.ContainerStart)
	body.AllowSync = new(plexapi.Flag(false))
	body.Title1 = sec.Title
	body.ViewGroup = map[string]string{"Series": "show", "Episode": "episode"}[types]
	body.ViewGroup = cmp.Or(body.ViewGroup, "movie")
	return plexapi.Send(w, r.Request, body)
}

func (l *Library) recentlyAdded(w http.ResponseWriter, r *plexapi.Request) error {
	sections, err := l.Refresh(r.Context(), false)
	if err != nil {
		return err
	}
	total := cmp.Or(r.ContainerSize, 30)
	each := max(5, (total-1)/max(1, len(sections))+1)
	lists := make([][]Metadata, len(sections))
	errs := make([]error, len(sections))
	var wg sync.WaitGroup
	for i := range sections {
		wg.Go(func() {
			var items []jellyfin.Item
			items, errs[i] = l.latest(r, &sections[i], each)
			lists[i] = l.mapAll(items, &sections[i], optionsFor(r))
		})
	}
	wg.Wait()
	merged := []Metadata{}
	for i := range lists {
		if errs[i] != nil {
			return errs[i]
		}
		merged = append(merged, lists[i]...)
	}
	slices.SortStableFunc(merged, func(a, b Metadata) int { return cmp.Compare(b.AddedAt, a.AddedAt) })
	return plexapi.Send(w, r.Request, list(merged[:min(total, len(merged))]))
}

func (l *Library) onDeck(w http.ResponseWriter, r *plexapi.Request) error {
	resume, err := l.jellyfin.Resume(r.Context(), "", 20)
	if err != nil {
		return err
	}
	next, err := l.jellyfin.NextUp(r.Context(), "", "", 20)
	if err != nil {
		return err
	}
	items, err := l.mapEach(r, distinct(append(resume, next...)))
	if err != nil {
		return err
	}
	return plexapi.Send(w, r.Request, list(items))
}

// itemID is the Jellyfin item behind the rating key captured by a route. It says nothing about whether
// the user may see it.
func (l *Library) itemID(captured string) (string, bool) {
	key, err := server.Decode(captured)
	if err != nil {
		return "", false
	}
	return l.store.JellyfinID(key)
}

// describe is one item of a metadata request.
func (l *Library) describe(r *plexapi.Request, id string) (Metadata, *store.Section, error) {
	ctx, o := r.Context(), optionsFor(r)
	item, err := l.jellyfin.Item(ctx, id)
	if err != nil {
		return Metadata{}, nil, err
	}
	sec, err := l.SectionFor(ctx, item)
	if err != nil {
		return Metadata{}, nil, err
	}
	node := l.Map(item, sec, o)
	if r.Query.Get("includeOnDeck") == "1" && item.Type == "Series" {
		next, err := l.jellyfin.NextUp(ctx, "", item.ID, 1)
		if err != nil {
			return Metadata{}, nil, err
		}
		if len(next) > 0 {
			node.OnDeck = &OnDeck{l.mapAll(next[:1], sec, o)}
		}
	}
	if r.Query.Get("includeChildren") == "1" && (item.Type == "Series" || item.Type == "Season") {
		var children []jellyfin.Item
		if item.Type == "Series" {
			children, err = l.jellyfin.Seasons(ctx, item.ID)
		} else {
			children, err = l.jellyfin.Episodes(ctx, cmp.Or(item.SeriesID, item.ParentID, item.ID), item.ID)
		}
		if err != nil {
			return Metadata{}, nil, err
		}
		node.Children = &Nested{len(children), l.mapAll(children, sec, o)}
	}
	return node, sec, nil
}

func (l *Library) metadata(w http.ResponseWriter, r *plexapi.Request) error {
	raw, err := server.Decode(r.Match[1])
	if err != nil {
		return err
	}
	var keys []string
	for key := range strings.SplitSeq(raw, ",") {
		if key = strings.TrimSpace(key); key != "" {
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		return status(w, http.StatusBadRequest, "Missing metadata key")
	}
	var (
		found   []Metadata
		section *store.Section
	)
	for _, key := range keys {
		id, ok := l.store.JellyfinID(key)
		if !ok {
			continue
		}
		node, sec, err := l.describe(r, id)
		if err != nil {
			l.log.Debug("Skipping metadata", "ratingKey", key, "err", err)
			continue
		}
		found = append(found, node)
		section = cmp.Or(section, sec)
	}
	if len(found) == 0 {
		return notFound(w, "Metadata not found")
	}
	body := list(found)
	body.in(section)
	return plexapi.Send(w, r.Request, body)
}

// parent looks up the item whose children are wanted, as the user.
func (l *Library) parent(r *plexapi.Request) (jellyfin.Item, *store.Section, bool, error) {
	id, ok := l.itemID(r.Match[1])
	if !ok {
		return jellyfin.Item{}, nil, false, nil
	}
	item, err := l.jellyfin.Item(r.Context(), id)
	if err != nil {
		return item, nil, false, err
	}
	sec, err := l.SectionFor(r.Context(), item)
	return item, sec, err == nil, err
}

func (l *Library) sendChildren(w http.ResponseWriter, r *plexapi.Request, parent jellyfin.Item,
	sec *store.Section, children []jellyfin.Item, parentIndex *int) error {
	body := list(l.mapAll(children, sec, optionsFor(r)))
	if sec != nil {
		body.LibrarySectionID, body.LibrarySectionTitle = sec.ID, sec.Title
	}
	body.AllowSync = new(plexapi.Flag(false))
	body.Key, _ = server.Decode(r.Match[1])
	body.ParentIndex, body.ParentTitle = parentIndex, parent.Name
	return plexapi.Send(w, r.Request, body)
}

func (l *Library) children(w http.ResponseWriter, r *plexapi.Request) error {
	parent, sec, ok, err := l.parent(r)
	if err != nil {
		return err
	}
	if !ok {
		return notFound(w, "Item not found")
	}
	ctx := r.Context()
	var children []jellyfin.Item
	switch parent.Type {
	case "Series":
		if children, err = l.jellyfin.Seasons(ctx, parent.ID); err == nil && len(children) == 0 {
			children, err = l.jellyfin.Episodes(ctx, parent.ID, "")
		}
	case "Season":
		children, err = l.jellyfin.Episodes(ctx, cmp.Or(parent.SeriesID, parent.ParentID, parent.ID), parent.ID)
	default:
		children, err = l.jellyfin.Children(ctx, parent.ID)
	}
	if err != nil {
		return err
	}
	return l.sendChildren(w, r, parent, sec, children, parent.IndexNumber)
}

func (l *Library) allLeaves(w http.ResponseWriter, r *plexapi.Request) error {
	parent, sec, ok, err := l.parent(r)
	if err != nil {
		return err
	}
	if !ok {
		return notFound(w, "Item not found")
	}
	series, season := cmp.Or(parent.SeriesID, parent.ID), ""
	switch parent.Type {
	case "Series":
		series = parent.ID
	case "Season":
		season = parent.ID
	}
	episodes, err := l.jellyfin.Episodes(r.Context(), series, season)
	if err != nil {
		return err
	}
	return l.sendChildren(w, r, parent, sec, episodes, nil)
}

func (l *Library) related(w http.ResponseWriter, r *plexapi.Request) error {
	nothing := func() error { return plexapi.Send(w, r.Request, list(nil)) }
	id, ok := l.itemID(r.Match[1])
	if !ok || !l.jellyfin.CanAccess(r.Context(), id) {
		return nothing()
	}
	similar, err := l.jellyfin.Similar(r.Context(), id, 16)
	if err != nil || len(similar) == 0 {
		return nothing()
	}
	items, err := l.mapEach(r, similar)
	if err != nil {
		return err
	}
	body := list(nil)
	body.Size = 1
	body.Hub = []Hub{{
		Title: "Similar", Type: items[0].Type, HubIdentifier: "movie.similar", Context: "hub.movie.similar",
		Size: len(items), Metadata: items,
	}}
	return plexapi.Send(w, r.Request, body)
}
