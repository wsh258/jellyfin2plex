package library

import (
	"slices"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
)

// ClientKind is what an app can play, roughly.
type ClientKind string

const (
	PlayStation ClientKind = "playstation"
	Native      ClientKind = "native"
	Web         ClientKind = "web"
)

// ClassifyClient goes by what an app says about itself. The order matters.
func ClassifyClient(platform, product, device, profileName string) ClientKind {
	hay := strings.ToLower(platform + " " + product + " " + device + " " + profileName)
	has := func(words ...string) bool {
		return slices.ContainsFunc(words, func(w string) bool { return strings.Contains(hay, w) })
	}
	switch {
	case has("playstation", "ps5", "ps4", "sony"):
		return PlayStation
	case has("infuse", "apple tv", "tvos", "ios", "android", "plex desktop", "plex for mac",
		"plex for windows", "plex for linux", "konvergo", "kodi", "pm4k", "shield", "fire tv", "roku"):
		return Native
	case has("web", "chrome", "firefox", "safari", "edge", "opera", "browser"):
		return Web
	}
	// Unknown TV and console apps safely get the PlayStation's MP4-first rules.
	return PlayStation
}

// optionsFor is how items are described to the client of a request.
func optionsFor(r *plexapi.Request) MapOptions {
	return MapOptions{
		ExposeSubtitleKeys: ClassifyClient(r.Platform, r.Product, r.Device, r.ProfileName) != Native,
		Full:               true,
	}
}
