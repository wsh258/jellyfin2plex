package jellyfin

import (
	"context"
	"net/http"
	"net/url"
	"time"
)

// Video asks for a video file as it is: method is GET or HEAD, and byteRange a Range header or "". The
// caller closes the body, and must have looked the item up as the user.
func (c *Client) Video(ctx context.Context, method, id, mediaSourceID, byteRange string) (*http.Response, error) {
	path := "/Videos/" + url.PathEscape(id) + "/stream"
	req, err := c.newRequest(ctx, method, path, url.Values{"static": {"true"}, "MediaSourceId": {mediaSourceID}}, nil)
	if err != nil {
		return nil, err
	}
	// Compression would lose the length and the meaning of a range.
	req.Header.Set("Accept-Encoding", "identity")
	if byteRange != "" {
		req.Header.Set("Range", byteRange)
	}
	return c.do(req, path)
}

// Stream asks for a playlist, init segment or media segment of an item's HLS stream. ref is a path below
// the item's, and rawQuery its query. The caller closes the body, and must have looked the item up as the
// user.
func (c *Client) Stream(ctx context.Context, id, ref, rawQuery string) (*http.Response, error) {
	path := "/videos/" + url.PathEscape(id) + "/" + ref
	req, err := c.newRequest(ctx, http.MethodGet, path, nil, nil)
	if err != nil {
		return nil, err
	}
	req.URL.RawQuery = rawQuery
	// Compression would lose the length.
	req.Header.Set("Accept-Encoding", "identity")
	return c.do(req, path)
}

// StopEncoding ends the transcoding of a playback. There being none is not an error.
func (c *Client) StopEncoding(ctx context.Context, deviceID, playSessionID string) error {
	const path = "/Videos/ActiveEncodings"
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodDelete, path,
		url.Values{"DeviceId": {deviceID}, "PlaySessionId": {playSessionID}}, nil)
	if err != nil {
		return err
	}
	res, err := c.do(req, path)
	if err != nil {
		return err
	}
	return res.Body.Close()
}
