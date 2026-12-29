package playback

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"
)

const signatureParam = "j2pSig"

// What Jellyfin's HLS output references, relative to /videos/{itemId}/.
var hlsAssetPaths = []*regexp.Regexp{
	regexp.MustCompile(`^(?:main|live)\.m3u8$`),
	regexp.MustCompile(`^hls1?/[A-Za-z0-9_-]+/(?:-1|\d+)\.(?:ts|mp4|m4s|aac|m4a|mp3)$`),
	regexp.MustCompile(`^[A-Za-z0-9_-]+/Subtitles/\d+/(?:subtitles\.m3u8|[Ss]tream\.vtt)$`),
	regexp.MustCompile(`^Trickplay/\d+/(?:tiles\.m3u8|\d+\.jpg)$`),
}

func isHLSAsset(assetPath string) bool {
	return slices.ContainsFunc(hlsAssetPaths, func(re *regexp.Regexp) bool { return re.MatchString(assetPath) })
}

var dotSegment = regexp.MustCompile(`(^|/)\.\.?(/|$)`)

// Neither secrets nor what Plex clients say of themselves is signed or passed on.
var unsigned = regexp.MustCompile(`(?i)^(?:api_?key|static|x-plex-.*)$`)

// canonicalQuery is a query as it is signed and sent to Jellyfin, written as URLSearchParams would.
func canonicalQuery(params [][2]string) string {
	var out []string
	for _, p := range params {
		if !unsigned.MatchString(p[0]) && p[0] != signatureParam {
			out = append(out, formEncode(p[0])+"="+formEncode(p[1]))
		}
	}
	return strings.Join(out, "&")
}

func formEncode(s string) string {
	// QueryEscape differs from URLSearchParams only in these two, and '%' itself is always escaped.
	return strings.NewReplacer("%2A", "*", "~", "%7E").Replace(url.QueryEscape(s))
}

// splitQuery reads a raw query as URLSearchParams does.
func splitQuery(raw string) [][2]string {
	var out [][2]string
	decode := func(s string) string {
		s = strings.ReplaceAll(s, "+", " ")
		if decoded, err := url.PathUnescape(s); err == nil {
			return decoded
		}
		return s
	}
	for part := range strings.SplitSeq(raw, "&") {
		if part != "" {
			name, value, _ := strings.Cut(part, "=")
			out = append(out, [2]string{decode(name), decode(value)})
		}
	}
	return out
}

// sign is the signature of one asset URL, so that only the URLs handed out can be fetched.
func (p *Playback) sign(token, itemID, assetPath, query string) string {
	mac := hmac.New(sha256.New, p.signingKey[:])
	mac.Write([]byte(strings.Join([]string{token, itemID, assetPath, query}, "\n")))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

var tagURI = regexp.MustCompile(`URI="([^"]+)"`)

// rewritePlaylist points the URIs of a Jellyfin playlist at this server, signed. subDir is that of the
// playlist, ending in '/', or "". Nothing of a URI's secrets is kept.
func (p *Playback) rewritePlaylist(content, token, itemID, subDir string) string {
	proxied := func(uri string) string {
		rawPath, rawQuery, _ := strings.Cut(uri, "?")
		rawQuery, _, _ = strings.Cut(rawQuery, "?")
		assetPath := strings.TrimLeft(rawPath, "/")
		switch {
		case dotSegment.MatchString(assetPath):
			// Resolved here: the signature has to cover the path the client will ask for.
			assetPath = strings.TrimPrefix(path.Clean("/"+subDir+assetPath), "/")
		case subDir != "" && !strings.HasPrefix(assetPath, subDir) && !strings.Contains(assetPath, "/"):
			assetPath = subDir + assetPath
		}
		query := canonicalQuery(splitQuery(rawQuery))
		signature := signatureParam + "=" + p.sign(token, itemID, assetPath, query)
		if query != "" {
			query += "&"
		}
		return "/video/:/transcode/universal/session/" + url.PathEscape(token) + "/" + assetPath + "?" + query + signature
	}
	lines := strings.Split(content, "\n")
	for i, line := range lines {
		if i < len(lines)-1 {
			line = strings.TrimSuffix(line, "\r")
		}
		switch trimmed := strings.TrimSpace(line); {
		case trimmed == "":
		case strings.HasPrefix(trimmed, "#"):
			line = tagURI.ReplaceAllStringFunc(line, func(tag string) string {
				return `URI="` + proxied(tag[len(`URI="`):len(tag)-1]) + `"`
			})
		default:
			line = proxied(trimmed)
		}
		lines[i] = line
	}
	return strings.Join(lines, "\n")
}
