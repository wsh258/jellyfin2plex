package jellyfin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
)

// Where the playback of an item counts as begun and as finished, in percent of its length.
const (
	minResumePercent = 5
	maxResumePercent = 90
)

// Subtitle asks for a subtitle track of an item, converted to the format. The caller closes the body, and
// must have checked CanAccess, or have the item from a lookup made as the user.
func (c *Client) Subtitle(ctx context.Context, id, mediaSourceID string, index int, format string) (*http.Response, error) {
	path := "/Videos/" + url.PathEscape(id) + "/" + url.PathEscape(mediaSourceID) + "/Subtitles/" +
		strconv.Itoa(index) + "/Stream." + url.PathEscape(format)
	req, err := c.newRequest(ctx, http.MethodGet, path, nil, nil)
	if err != nil {
		return nil, err
	}
	return c.do(req, path)
}

// write sends a change, with body as JSON unless nil.
func (c *Client) write(ctx context.Context, method, path string, params url.Values, body any) error {
	return c.writeAs(ctx, "", method, path, params, body)
}

// writeAs is write made under a device ID, or under the client's own if "".
func (c *Client) writeAs(ctx context.Context, deviceID, method, path string, params url.Values, body any) error {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := c.newRequest(ctx, method, path, params, reader)
	if err != nil {
		return err
	}
	if deviceID != "" {
		req.Header.Set("Authorization", c.authorization(deviceID))
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.do(req, path)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("Jellyfin %s %s failed: HTTP %d", method, path, res.StatusCode)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	return nil
}

// watched forgets the answers which a change of watch state makes stale.
func (c *Client) watched() { c.Invalidate("/Users/", "/Shows/NextUp") }

// Playback is how one player's playback is reported. Jellyfin shows the details of a transcoding only for
// reports which carry the device and play session IDs it was asked for with.
type Playback struct {
	DeviceID      string // "" for the client's own
	PlaySessionID string
	Transcoding   bool
}

type playbackReport struct {
	ItemID        string `json:"ItemId"`
	MediaSourceID string `json:"MediaSourceId"`
	PositionTicks *int64 `json:"PositionTicks,omitempty"`
	IsPaused      *bool  `json:"IsPaused,omitempty"`
	PlaySessionID string `json:"PlaySessionId"`
	PlayMethod    string `json:"PlayMethod"`
}

func (c *Client) report(ctx context.Context, path, id string, ticks *int64, paused *bool, as Playback) error {
	method := "DirectPlay"
	if as.Transcoding {
		method = "Transcode"
	}
	return c.writeAs(ctx, as.DeviceID, http.MethodPost, path, nil, playbackReport{ItemID: id, MediaSourceID: id,
		PositionTicks: ticks, IsPaused: paused, PlaySessionID: as.PlaySessionID, PlayMethod: method})
}

// ReportStart says that an item has begun to play.
func (c *Client) ReportStart(ctx context.Context, id string, as Playback) error {
	return c.report(ctx, "/Sessions/Playing", id, nil, nil, as)
}

// ReportProgress says how far an item has played, and saves that as where to resume it.
func (c *Client) ReportProgress(ctx context.Context, id string, ticks int64, paused bool, as Playback) error {
	ticks = max(0, ticks)
	if err := c.report(ctx, "/Sessions/Playing/Progress", id, &ticks, &paused, as); err != nil {
		return err
	}
	return c.saveResumePosition(ctx, id, ticks, false)
}

// ReportStopped says where an item stopped playing, and saves that as where to resume it.
func (c *Client) ReportStopped(ctx context.Context, id string, ticks int64, as Playback) error {
	ticks = max(0, ticks)
	if err := c.report(ctx, "/Sessions/Playing/Stopped", id, &ticks, nil, as); err != nil {
		return err
	}
	return c.saveResumePosition(ctx, id, ticks, true)
}

// ReportLeft ends what was reported one way, as playback goes on to be reported another. It saves nothing.
func (c *Client) ReportLeft(ctx context.Context, id string, as Playback) error {
	return c.report(ctx, "/Sessions/Playing/Stopped", id, nil, nil, as)
}

// saveResumePosition writes the user's resume position directly: Jellyfin accepts the playback reports
// but records them against no user when they are made with an API key.
func (c *Client) saveResumePosition(ctx context.Context, id string, ticks int64, stopped bool) error {
	item, err := c.Item(ctx, id)
	if err != nil {
		return err
	}
	var tooEarly, nearlyOver bool
	if item.RunTimeTicks != 0 {
		percent := float64(ticks) / float64(item.RunTimeTicks) * 100
		tooEarly, nearlyOver = percent < minResumePercent, percent > maxResumePercent
	}
	// While playing, the first and last moments leave what is stored alone.
	if !stopped && (tooEarly || nearlyOver) {
		c.watched()
		return nil
	}
	if nearlyOver {
		return c.MarkPlayed(ctx, id, true)
	}
	uid, err := c.UserID(ctx)
	if err != nil {
		return err
	}
	if tooEarly {
		ticks = 0
	}
	err = c.write(ctx, http.MethodPost, "/UserItems/"+url.PathEscape(id)+"/UserData", url.Values{"userId": {uid}},
		map[string]any{
			"PlaybackPositionTicks": ticks,
			"LastPlayedDate":        c.now().UTC().Format("2006-01-02T15:04:05.000Z07:00"),
		})
	if err != nil {
		return err
	}
	c.watched()
	return nil
}

// MarkPlayed marks an item as watched or unwatched. The caller must have checked CanAccess.
func (c *Client) MarkPlayed(ctx context.Context, id string, played bool) error {
	uid, err := c.UserID(ctx)
	if err != nil {
		return err
	}
	method := http.MethodDelete
	if played {
		method = http.MethodPost
	}
	path := "/Users/" + url.PathEscape(uid) + "/PlayedItems/" + url.PathEscape(id)
	if err := c.write(ctx, method, path, nil, nil); err != nil {
		return err
	}
	c.watched()
	return nil
}
