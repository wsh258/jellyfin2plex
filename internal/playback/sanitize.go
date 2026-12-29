package playback

import (
	"regexp"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/logx"
)

var urlRe = regexp.MustCompile(`(?i)(?:https?|rtmps?|rtsps?|ftp)://[^\s'"<>]+`)

func reduceURL(url string) string {
	start := strings.Index(url, "://") + 3
	authority := url[start:]
	if end := strings.IndexAny(authority, "/?#"); end >= 0 {
		authority = authority[:end]
	}
	host := strings.TrimRight(authority[strings.LastIndex(authority, "@")+1:], ":.,)]")
	out := url[:start] + host
	if strings.HasSuffix(url, ":") {
		out += ":" // that of a URL followed by ": reason"
	}
	return out
}

// sanitizeURLs is for logging error text which may quote a signed URL: only each URL's scheme and host
// are kept.
func sanitizeURLs(text string) string {
	return logx.RedactText(urlRe.ReplaceAllStringFunc(text, reduceURL))
}
