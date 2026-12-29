//go:build e2e

package plextv

import (
	"cmp"
	"os"
)

// endpoints are the base URLs of the fake plex.tv of the end-to-end test. Without one there is none,
// rather than the real one.
func endpoints() (plexTV, servers string) {
	url := cmp.Or(os.Getenv("E2E_PLEX_TV_URL"), "http://plextv.invalid")
	return url, url
}
