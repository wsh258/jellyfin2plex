//go:build !e2e

package plextv

// endpoints are the base URLs of plex.tv. Nothing can change them in a normal build: the server's tokens
// are sent there.
func endpoints() (plexTV, servers string) {
	return "https://plex.tv", "https://servers.plex.tv"
}
