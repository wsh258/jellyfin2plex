package store

import (
	"bytes"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func open(t *testing.T, dir string) *Store {
	t.Helper()
	s, err := Open(dir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func modeOf(t *testing.T, path string) fs.FileMode {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

func names(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

func TestNewDataIsPrivate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "nested", "data")
	s := open(t, dir)
	if err := s.Update(func(st *State) { st.Account.Token = "server-token" }); err != nil {
		t.Fatal(err)
	}
	s.RatingKey(strings.Repeat("a", 32))
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if got := modeOf(t, dir); got != 0o700 {
		t.Errorf("directory mode %o", got)
	}
	if got := modeOf(t, filepath.Join(dir, "state.json")); got != 0o600 {
		t.Errorf("file mode %o", got)
	}
	if got := names(t, dir); !slices.Equal(got, []string{"state.json"}) {
		t.Errorf("files %v", got)
	}
}

func TestStartTightensFilesButNotTheDirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"state.json": `{"version":1}`, "state.json.12.tmp": "{}", "other.txt": "x"} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		os.Chmod(path, 0o644)
	}
	open(t, dir)
	if got := modeOf(t, filepath.Join(dir, "state.json")); got != 0o600 {
		t.Errorf("state mode %o", got)
	}
	if got := modeOf(t, filepath.Join(dir, "other.txt")); got != 0o644 {
		t.Errorf("other mode %o", got)
	}
	if got := modeOf(t, dir); got != 0o755 {
		t.Errorf("directory mode %o", got)
	}
	if got := names(t, dir); !slices.Equal(got, []string{"other.txt", "state.json"}) {
		t.Errorf("files %v", got)
	}
}

func TestRefusedChmodOnlyWarns(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "state.json"), []byte(`{"version":1}`), 0o600)
	chmod = func(string, fs.FileMode) error { return errors.New("EPERM") }
	t.Cleanup(func() { chmod = os.Chmod })
	var buf bytes.Buffer
	if _, err := Open(dir, slog.New(slog.NewTextHandler(&buf, nil))); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "Could not restrict file permissions") {
		t.Error(buf.String())
	}
}

func TestBadStateIsKept(t *testing.T) {
	for _, content := range []string{"", "{", `{"version":2}`, `{}`} {
		dir := t.TempDir()
		path := filepath.Join(dir, "state.json")
		os.WriteFile(path, []byte(content), 0o600)
		if _, err := Open(dir, slog.New(slog.DiscardHandler)); err == nil {
			t.Errorf("%q was accepted", content)
		}
		if got, _ := os.ReadFile(path); string(got) != content {
			t.Errorf("%q was replaced by %q", content, got)
		}
	}
}

func TestStateSurvivesReopening(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	first := s.State()
	if len(first.MachineIdentifier) != 40 || len(first.ClientIdentifier) != 36 || first.Claimed() {
		t.Fatalf("new state %+v", first)
	}
	when := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	s.Update(func(st *State) {
		st.Account = Account{Token: "t", OwnerID: 7, OwnerUsername: "o"}
		st.Certificate = Certificate{CertPEM: "c", KeyPEM: "k", NotAfter: when}
		st.SharedTokens = []string{"a"}
		st.OwnerTokens = []OwnerToken{{Token: "o", VerifiedAt: when}}
	})
	want := s.State()
	id := strings.Repeat("AB", 16)
	key := s.RatingKey(id)
	sections, err := s.SyncSections([]SectionSpec{{LibraryID: "lib", Type: Movie, Title: "Films"}})
	if err != nil {
		t.Fatal(err)
	}
	audio, none := 2, -1
	s.SetTrackSelection("5", TrackSelection{AudioStreamIndex: &audio})
	s.SetTrackSelection("5", TrackSelection{SubtitleStreamIndex: &none})
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	r := open(t, dir)
	if got := r.State(); !reflect.DeepEqual(got, want) || !got.Claimed() {
		t.Errorf("state %+v, want %+v", got, want)
	}
	if got, ok := r.JellyfinID("10000"); key != 10000 || !ok || got != strings.ToLower(id) {
		t.Errorf("key %d is %q", key, got)
	}
	if got, ok := r.ExistingRatingKey(strings.ToLower(id)); !ok || got != key {
		t.Errorf("existing key %d", got)
	}
	if got := r.Sections(); !reflect.DeepEqual(got, sections) {
		t.Errorf("sections %+v", got)
	}
	if got := r.TrackSelection("5"); *got.AudioStreamIndex != 2 || *got.SubtitleStreamIndex != -1 {
		t.Errorf("tracks %+v", got)
	}
}

func TestDelayedSave(t *testing.T) {
	s := open(t, t.TempDir())
	s.RatingKey("x")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if raw, _ := os.ReadFile(s.path); strings.Contains(string(raw), `"x":10000`) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("not saved")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestJellyfinID(t *testing.T) {
	s := open(t, t.TempDir())
	s.RatingKey("x")
	for _, bad := range []string{"", "010000", "+10000", "10001", "x"} {
		if _, ok := s.JellyfinID(bad); ok {
			t.Errorf("%q was found", bad)
		}
	}
	if got, ok := s.JellyfinID(" " + strings.Repeat("F", 32)); !ok || got != strings.Repeat("f", 32) {
		t.Errorf("item ID gave %q", got)
	}
}

func TestSectionIDsAreStable(t *testing.T) {
	s := open(t, t.TempDir())
	a := SectionSpec{LibraryID: "a", Type: Movie, Title: "A"}
	b := SectionSpec{LibraryID: "b", Type: Show, Title: "B"}
	first, _ := s.SyncSections([]SectionSpec{a, b})
	a.Title = "Renamed"
	second, _ := s.SyncSections([]SectionSpec{b, a})
	if second[0].ID != 1 || second[0].Title != "Renamed" || second[0].UUID != first[0].UUID || second[1].ID != 2 {
		t.Errorf("sections %+v", second)
	}
	third, _ := s.SyncSections([]SectionSpec{b})
	fourth, _ := s.SyncSections([]SectionSpec{a, b})
	if len(third) != 1 || fourth[1].ID != 3 {
		t.Errorf("a removed section's ID was reused: %+v", fourth)
	}
	// The same seed as the TypeScript used.
	if got := deterministicUUID("jellyfin2plex:jellyfin:a:movie"); got != first[0].UUID || len(got) != 36 {
		t.Errorf("uuid %q", got)
	}
}

func TestConcurrentUse(t *testing.T) {
	s := open(t, t.TempDir())
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for _, id := range []string{"a", "b", "c"} {
				s.RatingKey(id)
				s.Update(func(st *State) { st.SharedTokens = append(st.SharedTokens, id) })
				_ = s.State()
				_ = s.TrackSelection(id)
			}
		})
	}
	wg.Wait()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if got := len(s.State().SharedTokens); got != 24 || s.RatingKey("d") != 10003 {
		t.Errorf("%d tokens", got)
	}
}
