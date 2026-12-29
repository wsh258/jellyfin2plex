package plexapi

import (
	"cmp"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/server"
)

// Request is a request with what Plex clients say about themselves.
type Request struct {
	*http.Request
	Path  string       // normalised, still percent-encoded
	Query server.Query // of the request target
	Match []string     // the groups captured by the route's pattern, the whole match first

	Token    string
	RemoteIP string

	ClientID, Product, Platform, PlatformVersion, Device, DeviceName string
	ProfileName, ProfileExtra, SessionID                             string
	ContainerStart, ContainerSize                                    int
}

// Param returns a header, or failing that the query parameter of the same name in any letter case.
func (r *Request) Param(name string) string {
	if v := strings.TrimSpace(r.Header.Get(name)); v != "" {
		return v
	}
	for _, p := range r.Query {
		if v := strings.TrimSpace(p.Value); v != "" && strings.EqualFold(p.Name, name) {
			return v
		}
	}
	return ""
}

func newRequest(r *http.Request, target server.Target) *Request {
	req := &Request{Request: r, Path: routePath(target.Path), Query: target.Query}
	req.Token = req.Param("X-Plex-Token")
	req.RemoteIP, _, _ = net.SplitHostPort(r.RemoteAddr)
	req.ClientID = cmp.Or(req.Param("X-Plex-Client-Identifier"), "unknown-client")
	req.Product = req.Param("X-Plex-Product")
	req.Platform = req.Param("X-Plex-Platform")
	req.PlatformVersion = req.Param("X-Plex-Platform-Version")
	req.Device = req.Param("X-Plex-Device")
	req.DeviceName = req.Param("X-Plex-Device-Name")
	req.ProfileName = req.Param("X-Plex-Client-Profile-Name")
	req.ProfileExtra = req.Param("X-Plex-Client-Profile-Extra")
	req.SessionID = cmp.Or(req.Param("X-Plex-Session-Identifier"), req.Param("X-Plex-Session-Id"),
		req.Query.Get("session"))
	req.ContainerStart = count(req.Param("X-Plex-Container-Start"))
	req.ContainerSize = count(req.Param("X-Plex-Container-Size"))
	return req
}

// count reads leading digits as parseInt does; anything else is 0.
func count(value string) int {
	value = strings.TrimPrefix(value, "+")
	end := 0
	for end < len(value) && value[end] >= '0' && value[end] <= '9' {
		end++
	}
	n, err := strconv.Atoi(value[:end])
	if err != nil {
		return 0
	}
	return n
}

// routePath collapses runs of '/' and drops a trailing one.
func routePath(path string) string {
	var out strings.Builder
	for i := range len(path) {
		if path[i] != '/' || i == 0 || path[i-1] != '/' {
			out.WriteByte(path[i])
		}
	}
	return cmp.Or(strings.TrimRight(out.String(), "/"), "/")
}

// client names the app in the log.
func (r *Request) client() string { return cmp.Or(r.Product, r.Platform) }
