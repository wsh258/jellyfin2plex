// Package jellyfin asks the Jellyfin server about what one user may see.
//
// The API key is not limited to that user. Call CanAccess before using it on an item ID which a client
// supplied; the other lookups here are made as the user.
package jellyfin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const itemFields = "MediaSources,MediaStreams,Overview,Genres,People,Studios,ProviderIds,DateCreated," +
	"PremiereDate,Path,Taglines,OfficialRating,CommunityRating,ChildCount,RecursiveItemCount,OriginalTitle," +
	"SortName,BasicSyncInfo"

const (
	requestTimeout = 15 * time.Second
	maxResponse    = 64 << 20
)

// Responses from these paths are limited to what the user may see.
var userScoped = regexp.MustCompile(`^/(?:Users/[^/]+/(?:Items|Views)|Shows/)`)

// Client talks to Jellyfin as one user.
type Client struct {
	baseURL, apiKey, username string
	log                       *slog.Logger
	http                      *http.Client
	now                       func() time.Time

	mu     sync.Mutex
	userID string

	cache   responses
	visible sightings
}

// New returns a client for the named user.
func New(baseURL, apiKey, username string, log *slog.Logger) *Client {
	return &Client{
		baseURL: baseURL, apiKey: apiKey, username: username, log: log, now: time.Now,
		http: &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("too many redirects")
			}
			// The key goes to no other host.
			if req.URL.Host != via[0].URL.Host {
				req.Header.Del("X-Emby-Token")
				req.Header.Del("Authorization")
			}
			return nil
		}},
	}
}

func (c *Client) newRequest(ctx context.Context, method, path string, params url.Values, body io.Reader) (*http.Request, error) {
	target := c.baseURL + path
	if len(params) > 0 {
		target += "?" + params.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, target, body)
	if err != nil {
		return nil, fmt.Errorf("Jellyfin %s %s: invalid request", method, path)
	}
	req.Header.Set("X-Emby-Token", c.apiKey)
	req.Header.Set("Authorization", c.authorization("jellyfin2plex"))
	return req, nil
}

func (c *Client) authorization(deviceID string) string {
	return `MediaBrowser Client="Jellyfin2Plex", Device="Server", DeviceId="` + deviceID +
		`", Version="1.0.0", Token="` + c.apiKey + `"`
}

// do sends a request. Its errors name the path but never the query.
func (c *Client) do(req *http.Request, path string) (*http.Response, error) {
	res, err := c.http.Do(req)
	if err != nil {
		var urlError *url.Error
		if errors.As(err, &urlError) {
			err = urlError.Err
		}
		return nil, fmt.Errorf("Jellyfin %s %s failed: %w", req.Method, path, err)
	}
	return res, nil
}

// get reads JSON into out, from the cache if an answer no older than ttl is held.
func (c *Client) get(ctx context.Context, path string, params url.Values, ttl time.Duration, out any) error {
	key := path + "?" + params.Encode()
	if body, ok := c.cache.get(key, c.now()); ok {
		return json.Unmarshal(body, out)
	}

	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodGet, path, params, nil)
	if err != nil {
		return err
	}
	res, err := c.do(req, path)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		text, _ := io.ReadAll(io.LimitReader(res.Body, 200))
		return fmt.Errorf("Jellyfin GET %s failed: HTTP %d %s", path, res.StatusCode, text)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxResponse+1))
	if err != nil {
		return fmt.Errorf("Jellyfin GET %s: %w", path, err)
	}
	if len(body) > maxResponse {
		return fmt.Errorf("Jellyfin GET %s: response too large", path)
	}
	if err := json.NewDecoder(bytes.NewReader(body)).Decode(out); err != nil {
		return fmt.Errorf("Jellyfin GET %s: %w", path, err)
	}
	if userScoped.MatchString(path) {
		c.remember(out)
	}
	if ttl > 0 {
		c.cache.put(key, body, c.now(), ttl)
	}
	return nil
}

// remember notes every ID in a user-scoped response for which clients are later handed image URLs.
func (c *Client) remember(response any) {
	var items []Item
	switch v := response.(type) {
	case *Items:
		items = v.Items
	case *[]Item:
		items = *v
	case *Item:
		items = []Item{*v}
	}
	now := c.now()
	for _, item := range items {
		c.visible.add(item.ID, now)
		c.visible.add(item.SeriesID, now)
		c.visible.add(item.SeasonID, now)
		for _, person := range item.People {
			c.visible.add(person.ID, now)
		}
	}
}

// Invalidate forgets the cached answers for paths with any of the prefixes; with none, everything,
// including what has been seen to be visible.
func (c *Client) Invalidate(prefixes ...string) {
	if len(prefixes) == 0 {
		c.visible.clear()
		prefixes = []string{""}
	}
	c.cache.invalidate(prefixes)
}

// SystemInfo describes the server.
func (c *Client) SystemInfo(ctx context.Context) (SystemInfo, error) {
	var info SystemInfo
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	err := c.get(ctx, "/System/Info", nil, 0, &info)
	return info, err
}

// UserID returns the ID of the named user. No other user is ever used in its place: that could expose
// private libraries.
func (c *Client) UserID(ctx context.Context) (string, error) {
	c.mu.Lock()
	id := c.userID
	c.mu.Unlock()
	if id != "" {
		return id, nil
	}
	var users []User
	if err := c.get(ctx, "/Users", nil, time.Minute, &users); err != nil {
		return "", err
	}
	for _, user := range users {
		if !strings.EqualFold(user.Name, c.username) {
			continue
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		// Concurrent callers all get here; only the first one reports.
		if c.userID == "" && user.Policy.IsAdministrator {
			c.log.Warn("The mapped Jellyfin user is an administrator. Create a dedicated non-admin user with access "+
				"to only the libraries to be shared, and set JELLYFIN_USERNAME to it.", "user", user.Name)
		}
		c.userID = user.ID
		return c.userID, nil
	}
	return "", fmt.Errorf("JELLYFIN_USERNAME %q matches no Jellyfin user; correct it", c.username)
}

// asUser makes params for the lookups under /Users/{id}.
func (c *Client) asUser(ctx context.Context, path string, params url.Values, ttl time.Duration, out any) error {
	uid, err := c.UserID(ctx)
	if err != nil {
		return err
	}
	return c.get(ctx, "/Users/"+url.PathEscape(uid)+path, params, ttl, out)
}

// forUser is for the lookups which name the user in the query.
func (c *Client) forUser(ctx context.Context, path string, params url.Values, ttl time.Duration, out any) error {
	uid, err := c.UserID(ctx)
	if err != nil {
		return err
	}
	params.Set("UserId", uid)
	return c.get(ctx, path, params, ttl, out)
}

// set adds the parameters which have a value.
func set(params url.Values, pairs ...string) url.Values {
	for i := 0; i < len(pairs); i += 2 {
		if pairs[i+1] != "" {
			params.Set(pairs[i], pairs[i+1])
		}
	}
	return params
}

func fields(pairs ...string) url.Values {
	return set(url.Values{"Fields": {itemFields}}, pairs...)
}

// Views returns the libraries of the user.
func (c *Client) Views(ctx context.Context) ([]Item, error) {
	var out Items
	err := c.asUser(ctx, "/Views", nil, 30*time.Second, &out)
	return out.Items, err
}

// Count says how many items of a type are anywhere below a parent.
func (c *Client) Count(ctx context.Context, parentID, itemType string) (int, error) {
	var out Items
	err := c.asUser(ctx, "/Items", url.Values{
		"ParentId": {parentID}, "Recursive": {"true"}, "IncludeItemTypes": {itemType}, "Limit": {"0"},
	}, 30*time.Second, &out)
	if out.TotalRecordCount == nil {
		return 0, err
	}
	return *out.TotalRecordCount, err
}

// Query narrows a listing of a library. Zero values are not sent.
type Query struct {
	ParentID, IncludeItemTypes, SortBy, SortOrder string
	Genres, Years, NameStartsWith, Filters        string
	SearchTerm                                    string
	Start                                         *int
	Limit                                         int
	Unplayed                                      bool
}

// List returns the items below a library.
func (c *Client) List(ctx context.Context, q Query) (Items, error) {
	params := fields("ParentId", q.ParentID, "Recursive", "true", "IncludeItemTypes", q.IncludeItemTypes,
		"SortBy", q.SortBy, "SortOrder", q.SortOrder, "Genres", q.Genres, "Years", q.Years,
		"NameStartsWith", q.NameStartsWith, "Filters", q.Filters, "SearchTerm", q.SearchTerm)
	if q.Start != nil {
		params.Set("StartIndex", strconv.Itoa(*q.Start))
	}
	if q.Limit > 0 {
		params.Set("Limit", strconv.Itoa(q.Limit))
	}
	if q.Unplayed {
		params.Set("IsPlayed", "false")
	}
	var out Items
	err := c.asUser(ctx, "/Items", params, 15*time.Second, &out)
	return out, err
}

// Latest returns what was most recently added below a library. It may answer with nothing where List
// would not.
func (c *Client) Latest(ctx context.Context, parentID, includeItemTypes string, limit int) ([]Item, error) {
	var out []Item
	err := c.asUser(ctx, "/Items/Latest", fields("ParentId", parentID, "IncludeItemTypes", includeItemTypes,
		"Limit", strconv.Itoa(limit), "GroupItems", "false"), 15*time.Second, &out)
	return out, err
}

// Item returns one item, or an error if the user cannot see it.
func (c *Client) Item(ctx context.Context, id string) (Item, error) {
	var out Item
	err := c.asUser(ctx, "/Items/"+url.PathEscape(id), fields(), 10*time.Second, &out)
	if err == nil && out.ID == "" {
		err = errors.New("Jellyfin returned no item")
	}
	return out, err
}

// CanAccess reports whether the user may see an item. Anything which cannot be confirmed is refused.
func (c *Client) CanAccess(ctx context.Context, id string) bool {
	if c.visible.has(id, c.now()) {
		return true
	}
	if _, err := c.Item(ctx, id); err != nil {
		return false
	}
	c.visible.add(id, c.now())
	return true
}

// Children returns the items directly in a parent.
func (c *Client) Children(ctx context.Context, parentID string) ([]Item, error) {
	var out Items
	err := c.asUser(ctx, "/Items", fields("ParentId", parentID, "Recursive", "false",
		"SortBy", "ParentIndexNumber,IndexNumber,SortName", "SortOrder", "Ascending"), 15*time.Second, &out)
	return out.Items, err
}

// Seasons returns the seasons of a series.
func (c *Client) Seasons(ctx context.Context, seriesID string) ([]Item, error) {
	var out Items
	err := c.forUser(ctx, "/Shows/"+url.PathEscape(seriesID)+"/Seasons", fields(), 20*time.Second, &out)
	return out.Items, err
}

// Episodes returns the episodes of a series, or of one of its seasons.
func (c *Client) Episodes(ctx context.Context, seriesID, seasonID string) ([]Item, error) {
	var out Items
	err := c.forUser(ctx, "/Shows/"+url.PathEscape(seriesID)+"/Episodes", fields("SeasonId", seasonID),
		20*time.Second, &out)
	return out.Items, err
}

// Resume returns the partly watched videos, of one library if parentID is given.
func (c *Client) Resume(ctx context.Context, parentID string, limit int) ([]Item, error) {
	var out Items
	err := c.asUser(ctx, "/Items/Resume", fields("ParentId", parentID, "MediaTypes", "Video",
		"Limit", strconv.Itoa(limit), "Recursive", "true"), 5*time.Second, &out)
	return out.Items, err
}

// NextUp returns the next episodes to watch, of one library or series if given.
func (c *Client) NextUp(ctx context.Context, parentID, seriesID string, limit int) ([]Item, error) {
	var out Items
	err := c.forUser(ctx, "/Shows/NextUp", fields("ParentId", parentID, "SeriesId", seriesID,
		"Limit", strconv.Itoa(limit)), 5*time.Second, &out)
	return out.Items, err
}

// Similar returns items like one. The caller must have checked CanAccess.
func (c *Client) Similar(ctx context.Context, id string, limit int) ([]Item, error) {
	var out Items
	err := c.forUser(ctx, "/Items/"+url.PathEscape(id)+"/Similar", fields("Limit", strconv.Itoa(limit)),
		time.Minute, &out)
	return out.Items, err
}

// Genres returns the genres of a library.
func (c *Client) Genres(ctx context.Context, parentID, includeItemTypes string) ([]Item, error) {
	var out Items
	err := c.forUser(ctx, "/Genres", url.Values{
		"ParentId": {parentID}, "IncludeItemTypes": {includeItemTypes}, "Recursive": {"true"},
	}, time.Minute, &out)
	return out.Items, err
}

// Ancestors returns the folders above an item.
func (c *Client) Ancestors(ctx context.Context, id string) ([]Item, error) {
	var out []Item
	err := c.forUser(ctx, "/Items/"+url.PathEscape(id)+"/Ancestors", url.Values{}, time.Minute, &out)
	return out, err
}

// Image opens an image of an item, which the caller closes. The caller must have checked CanAccess, or
// have the ID from a lookup made as the user.
func (c *Client) Image(ctx context.Context, id, kind string, params url.Values) (*http.Response, error) {
	path := "/Items/" + url.PathEscape(id) + "/Images/" + url.PathEscape(kind)
	req, err := c.newRequest(ctx, http.MethodGet, path, params, nil)
	if err != nil {
		return nil, err
	}
	return c.do(req, path)
}
