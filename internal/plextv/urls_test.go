//go:build !e2e

package plextv

import (
	"go/build"
	"os"
	"strings"
	"testing"
)

func TestNormalBuildCannotRedirectPlexTV(t *testing.T) {
	t.Setenv("E2E_PLEX_TV_URL", "http://attacker.example")
	if plexTV, servers := endpoints(); plexTV != "https://plex.tv" || servers != "https://servers.plex.tv" {
		t.Error(plexTV, servers)
	}
	if got := pubsubURL("a.plex.bz"); got != "https://a.plex.bz:443" {
		t.Error(got)
	}

	// The files compiled without tags have nothing which reads an override.
	pkg, err := build.Default.ImportDir(".", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(pkg.GoFiles) == 0 {
		t.Fatal("no files")
	}
	for _, file := range pkg.GoFiles {
		source, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, mark := range []string{"E2E_", "Getenv", "LookupEnv", "os.Environ"} {
			if strings.Contains(string(source), mark) {
				t.Errorf("%s mentions %s", file, mark)
			}
		}
	}
}
