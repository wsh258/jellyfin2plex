//go:build !e2e

package plextv

import (
	"net"
	"net/url"
)

// endpoints are the base URLs of plex.tv. Nothing can change them in a normal build: the server's tokens
// are sent there.
func endpoints() (plexTV, servers string) {
	return "https://plex.tv", "https://servers.plex.tv"
}

// pubsubURL is the base URL of a pubsub server which plex.tv names.
func pubsubURL(host string) string {
	return (&url.URL{Scheme: "https", Host: net.JoinHostPort(host, "443")}).String()
}
