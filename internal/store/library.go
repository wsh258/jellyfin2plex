package store

import (
	"cmp"
	"crypto/sha1"
	"encoding/hex"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const firstRatingKey = 10000

// SectionType is "movie" or "show".
type SectionType string

const (
	Movie SectionType = "movie"
	Show  SectionType = "show"
)

// SectionSpec describes a library section as discovered.
type SectionSpec struct {
	LibraryID  string      `json:"libraryId"`
	Type       SectionType `json:"type"`
	Title      string      `json:"title"`
	SourceName string      `json:"sourceName"`
	IsSplit    bool        `json:"isSplit"`
}

// Section is a discovered section with its stable identifiers.
type Section struct {
	SectionSpec
	ID   int    `json:"sectionId"`
	UUID string `json:"uuid"`
}

// TrackSelection is the chosen streams of a part; nil means no choice has been made.
type TrackSelection struct {
	AudioStreamIndex    *int `json:"audioStreamIndex,omitempty"`
	SubtitleStreamIndex *int `json:"subtitleStreamIndex,omitempty"` // -1 means none
}

type library struct {
	NextRatingKey   int                       `json:"nextRatingKey"`
	RatingKeys      map[string]int            `json:"ratingKeys,omitempty"` // by Jellyfin item ID
	NextSectionID   int                       `json:"nextSectionId"`
	Sections        []Section                 `json:"sections,omitempty"`
	TrackSelections map[string]TrackSelection `json:"trackSelections,omitempty"` // by part key
}

func (l *library) init() {
	l.NextRatingKey = max(l.NextRatingKey, firstRatingKey)
	l.NextSectionID = max(l.NextSectionID, 1)
	if l.RatingKeys == nil {
		l.RatingKeys = map[string]int{}
	}
	if l.TrackSelections == nil {
		l.TrackSelections = map[string]TrackSelection{}
	}
}

var itemID = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)

func normaliseItemID(id string) string {
	if itemID.MatchString(id) {
		return strings.ToLower(id)
	}
	return id
}

// RatingKey returns the rating key of a Jellyfin item, assigning one if it has none.
func (s *Store) RatingKey(id string) int {
	id = normaliseItemID(id)
	s.mu.Lock()
	defer s.mu.Unlock()
	if key, ok := s.data.RatingKeys[id]; ok {
		return key
	}
	key := s.data.NextRatingKey
	s.data.NextRatingKey++
	s.data.RatingKeys[id] = key
	s.keyTo[key] = id
	s.saveSoon()
	return key
}

// ExistingRatingKey returns the rating key of a Jellyfin item only if it has one.
func (s *Store) ExistingRatingKey(id string) (int, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key, ok := s.data.RatingKeys[normaliseItemID(id)]
	return key, ok
}

// JellyfinID returns the item behind a rating key. An item ID is returned as it is.
func (s *Store) JellyfinID(ratingKey string) (string, bool) {
	ratingKey = strings.TrimSpace(ratingKey)
	if itemID.MatchString(ratingKey) {
		return strings.ToLower(ratingKey), true
	}
	key, err := strconv.Atoi(ratingKey)
	// Only the canonical spelling of a number is a rating key.
	if err != nil || strconv.Itoa(key) != ratingKey {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.keyTo[key]
	return id, ok
}

// Sections returns the sections, in order of ID.
func (s *Store) Sections() []Section {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.data.Sections)
}

// SyncSections replaces the sections with those discovered, keeping the ID of each which is already
// known by its library and type. It saves if anything changed.
func (s *Store) SyncSections(found []SectionSpec) ([]Section, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	type signature struct {
		library string
		kind    SectionType
	}
	known := map[signature]Section{}
	for _, section := range s.data.Sections {
		known[signature{section.LibraryID, section.Type}] = section
	}

	changed := len(found) != len(s.data.Sections)
	next := make([]Section, 0, len(found))
	for _, spec := range found {
		section, ok := known[signature{spec.LibraryID, spec.Type}]
		if !ok {
			changed = true
			section.ID = s.data.NextSectionID
			s.data.NextSectionID++
			section.UUID = deterministicUUID("jellyfin2plex:jellyfin:" + spec.LibraryID + ":" + string(spec.Type))
		} else if section.SectionSpec != spec {
			changed = true
		}
		section.SectionSpec = spec
		next = append(next, section)
	}
	slices.SortStableFunc(next, func(a, b Section) int { return cmp.Compare(a.ID, b.ID) })

	var err error
	if changed {
		s.data.Sections = next
		err = s.save()
	}
	return slices.Clone(s.data.Sections), err
}

func deterministicUUID(seed string) string {
	sum := sha1.Sum([]byte(seed))
	h := hex.EncodeToString(sum[:])
	return h[0:8] + "-" + h[8:12] + "-4" + h[13:16] + "-8" + h[17:20] + "-" + h[20:32]
}

// TrackSelection returns the choice made for a part.
func (s *Store) TrackSelection(partKey string) TrackSelection {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data.TrackSelections[partKey].clone()
}

// SetTrackSelection applies the non-nil fields of patch to the choice for a part.
func (s *Store) SetTrackSelection(partKey string, patch TrackSelection) TrackSelection {
	s.mu.Lock()
	defer s.mu.Unlock()
	patch = patch.clone()
	next := s.data.TrackSelections[partKey]
	if patch.AudioStreamIndex != nil {
		next.AudioStreamIndex = patch.AudioStreamIndex
	}
	if patch.SubtitleStreamIndex != nil {
		next.SubtitleStreamIndex = patch.SubtitleStreamIndex
	}
	s.data.TrackSelections[partKey] = next
	s.saveSoon()
	return next.clone()
}

func (t TrackSelection) clone() TrackSelection {
	copyOf := func(p *int) *int {
		if p == nil {
			return nil
		}
		return new(*p)
	}
	return TrackSelection{copyOf(t.AudioStreamIndex), copyOf(t.SubtitleStreamIndex)}
}
