package server

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ErrBadRequest marks input from a client which cannot be understood; it is answered with 400.
var ErrBadRequest = errors.New("bad request")

func badRequest(what string) error { return fmt.Errorf("%w: %s", ErrBadRequest, what) }

// Param is one parameter of a query.
type Param struct{ Name, Value string }

// Query is the parameters of a query, in the order given.
type Query []Param

// Get returns the first value of the parameter of exactly this name, or "".
func (q Query) Get(name string) string {
	for _, p := range q {
		if p.Name == name {
			return p.Value
		}
	}
	return ""
}

// Target is the path and query of a request.
type Target struct {
	// Path is still percent-encoded, with dot segments resolved as a browser would resolve them.
	Path  string
	Query Query
}

// Decode is decodeURIComponent: percent-encoding which must give valid UTF-8.
func Decode(value string) (string, error) {
	decoded, err := url.PathUnescape(value)
	if err != nil || !utf8.ValidString(decoded) {
		return "", badRequest("malformed percent-encoding")
	}
	return decoded, nil
}

// ParseTarget checks the Host header and request target, and returns the target's path and query. The
// Host header plays no part in reading the target.
func ParseTarget(r *http.Request) (Target, error) {
	// net/http answers a missing Host itself from HTTP/1.1, so there an empty one was sent as such.
	if (r.Host != "" || r.ProtoAtLeast(1, 1)) && !validHost(r.Host) {
		return Target{}, badRequest("malformed Host header")
	}

	target := r.RequestURI
	if target == "*" && r.Method == http.MethodOptions {
		target = "/"
	}
	target, _, _ = strings.Cut(target, "#")
	for _, scheme := range []string{"http://", "https://"} {
		// Absolute-form: keep the path and query, discard the authority.
		if len(target) > len(scheme) && strings.EqualFold(target[:len(scheme)], scheme) {
			rest := target[len(scheme):]
			end := strings.IndexAny(rest, `/\?`)
			switch {
			case end == 0:
				return Target{}, badRequest("malformed request target")
			case end < 0:
				target = "/"
			case rest[end] == '?':
				target = "/" + rest[end:]
			default:
				target = rest[end:]
			}
			break
		}
	}
	// `//name/path` stays a path and names no authority.
	if !strings.HasPrefix(target, "/") {
		return Target{}, badRequest("malformed request target")
	}

	path, query, _ := strings.Cut(target, "?")
	for _, part := range []string{path, query} {
		if _, err := Decode(part); err != nil {
			return Target{}, err
		}
	}
	return Target{Path: normalisePath(path), Query: parseQuery(query)}, nil
}

func validHost(host string) bool {
	if host == "" || strings.ContainsAny(host, " \t\r\n\v\f/\\?#@") {
		return false
	}
	u, err := url.Parse("http://" + host)
	if err != nil || u.Host != host || u.Hostname() == "" {
		return false
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil || n > 65535 {
			return false
		}
	}
	return true
}

// parseQuery reads a query as URLSearchParams does, which unlike net/url gives ';' no meaning. The
// encoding has been checked already.
func parseQuery(raw string) Query {
	var query Query
	for part := range strings.SplitSeq(raw, "&") {
		if part == "" {
			continue
		}
		name, value, _ := strings.Cut(part, "=")
		decode := func(s string) string {
			s = strings.ReplaceAll(s, "+", " ")
			if decoded, err := url.PathUnescape(s); err == nil {
				return decoded
			}
			return s
		}
		query = append(query, Param{decode(name), decode(value)})
	}
	return query
}

// normalisePath does to a path what the URL parser of a browser does: '\' is '/', unusual bytes are
// encoded and dot segments, however written, are resolved.
func normalisePath(path string) string {
	var encoded strings.Builder
	for i := range len(path) {
		switch c := path[i]; {
		case c == '\\':
			encoded.WriteByte('/')
		case c <= ' ' || c > '~' || strings.IndexByte("\"#<>?`{}", c) >= 0:
			fmt.Fprintf(&encoded, "%%%02X", c)
		default:
			encoded.WriteByte(c)
		}
	}

	segments := strings.Split(strings.TrimPrefix(encoded.String(), "/"), "/")
	kept := make([]string, 0, len(segments))
	for i, segment := range segments {
		last := i == len(segments)-1
		switch strings.ReplaceAll(strings.ToLower(segment), "%2e", ".") {
		case "..":
			if len(kept) > 0 {
				kept = kept[:len(kept)-1]
			}
		case ".":
		default:
			kept = append(kept, segment)
			continue
		}
		if last {
			kept = append(kept, "")
		}
	}
	return "/" + strings.Join(kept, "/")
}

// SameOrigin is true if the request carries no Origin header, or one naming the same host as the Host
// header.
func SameOrigin(r *http.Request) bool {
	values := r.Header.Values("Origin")
	if len(values) == 0 {
		return true
	}
	from, err := url.Parse(values[0])
	if len(values) > 1 || err != nil || from.Host == "" {
		return false
	}
	// Both are read with the Origin's scheme so that default ports and letter case compare alike.
	normal := func(host string) string {
		host = strings.ToLower(host)
		switch from.Scheme {
		case "http":
			host = strings.TrimSuffix(host, ":80")
		case "https":
			host = strings.TrimSuffix(host, ":443")
		}
		return strings.TrimSuffix(host, ":")
	}
	return normal(from.Host) == normal(r.Host)
}
