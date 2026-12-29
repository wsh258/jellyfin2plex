package jellyfin

import (
	"context"
	"net/http"
	"net/url"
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
