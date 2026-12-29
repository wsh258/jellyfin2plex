// Package store keeps the persistent state in one versioned file, private to its owner.
package store

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const version = 1

// Account is the claim: the server's plex.tv token and its owner. The server is claimed while Token is
// set.
type Account struct {
	Token         string `json:"token,omitempty"`
	OwnerID       int64  `json:"ownerId,omitempty"`
	OwnerUsername string `json:"ownerUsername,omitempty"`
	OwnerEmail    string `json:"ownerEmail,omitempty"`
	OwnerTitle    string `json:"ownerTitle,omitempty"`
	OwnerThumb    string `json:"ownerThumb,omitempty"`
}

// Certificate is the plex.direct certificate and the record of requesting it.
type Certificate struct {
	CertPEM          string    `json:"certPem,omitempty"`
	KeyPEM           string    `json:"keyPem,omitempty"`
	Hash             string    `json:"hash,omitempty"`
	Subject          string    `json:"subject,omitempty"`
	UpdatedAt        time.Time `json:"updatedAt,omitzero"`
	NotAfter         time.Time `json:"notAfter,omitzero"`
	LastCSRAttemptAt time.Time `json:"lastCsrAttemptAt,omitzero"`
	LastCSRError     string    `json:"lastCsrError,omitempty"` // redact before storing
}

// OwnerToken is a token which plex.tv has confirmed belongs to the owner.
type OwnerToken struct {
	Token      string    `json:"token"`
	VerifiedAt time.Time `json:"verifiedAt,omitzero"`
}

// State is everything but the library data.
type State struct {
	MachineIdentifier string      `json:"machineIdentifier"`
	ClientIdentifier  string      `json:"clientIdentifier"`
	Account           Account     `json:"account,omitzero"`
	Certificate       Certificate `json:"certificate,omitzero"`
	// SharedTokens is the access list synced from plex.tv.
	SharedTokens []string     `json:"sharedTokens,omitempty"`
	OwnerTokens  []OwnerToken `json:"ownerTokens,omitempty"`
}

// Claimed reports whether the server is claimed.
func (s State) Claimed() bool { return s.Account.Token != "" }

func (s State) clone() State {
	s.SharedTokens = slices.Clone(s.SharedTokens)
	s.OwnerTokens = slices.Clone(s.OwnerTokens)
	return s
}

type data struct {
	Version int `json:"version"`
	State
	library
}

// Store holds the state. It is safe for concurrent use.
type Store struct {
	path string
	log  *slog.Logger

	mu    sync.Mutex
	data  data
	keyTo map[int]string // the reverse of data.RatingKeys
	timer *time.Timer    // a delayed save which is due
}

// Open reads the state in dir, creating both as needed. A state file which cannot be read or understood
// is an error, so that it is not replaced.
func Open(dir string, log *slog.Logger) (*Store, error) {
	if err := ensurePrivateDir(dir); err != nil {
		return nil, fmt.Errorf("data directory: %w", err)
	}
	tighten(dir, log)
	s := &Store{path: filepath.Join(dir, stateFile), log: log, keyTo: map[int]string{}}

	raw, err := os.ReadFile(s.path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		s.data.Version = version
	case err != nil:
		return nil, fmt.Errorf("state file: %w", err)
	default:
		if err := json.Unmarshal(raw, &s.data); err != nil {
			// The decoder's message may quote the content.
			return nil, fmt.Errorf("state file %s is damaged", s.path)
		}
		if s.data.Version != version {
			return nil, fmt.Errorf("state file %s has version %d, not %d", s.path, s.data.Version, version)
		}
	}
	s.data.library.init()
	for id, key := range s.data.RatingKeys {
		s.keyTo[key] = id
	}

	if s.data.MachineIdentifier == "" || s.data.ClientIdentifier == "" {
		if s.data.MachineIdentifier == "" {
			s.data.MachineIdentifier = fmt.Sprintf("%x", random(20))
		}
		if s.data.ClientIdentifier == "" {
			s.data.ClientIdentifier = newUUID()
		}
		if err := s.save(); err != nil {
			return nil, fmt.Errorf("state file: %w", err)
		}
	}
	return s, nil
}

// State returns a copy of the state.
func (s *Store) State() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data.State.clone()
}

// Update changes the state and saves it. The change holds in memory even if saving fails.
func (s *Store) Update(change func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.data.State.clone()
	change(&next)
	s.data.State = next.clone()
	return s.save()
}

// Close saves anything still due.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.timer == nil {
		return nil
	}
	return s.save()
}

// save writes the file. The caller holds mu.
func (s *Store) save() error {
	raw, err := json.Marshal(s.data)
	if err != nil {
		return err
	}
	if err := ensurePrivateDir(filepath.Dir(s.path)); err != nil {
		return err
	}
	if err := writePrivateFile(s.path, raw); err != nil {
		return err
	}
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	return nil
}

// saveSoon gathers a burst of small changes into one write. The caller holds mu.
func (s *Store) saveSoon() {
	if s.timer != nil {
		return
	}
	s.timer = time.AfterFunc(300*time.Millisecond, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.timer == nil {
			return
		}
		if err := s.save(); err != nil {
			// The next change or Close retries.
			s.timer = nil
			s.log.Error("Failed to save the state", "err", err)
		}
	})
}

func random(n int) []byte {
	b := make([]byte, n)
	rand.Read(b) // never fails
	return b
}

func newUUID() string {
	b := random(16)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
