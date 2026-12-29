package admin

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/sam-truscott/jellyfin2plex/internal/logx"
)

const tokenFile = "admin-token"

// ResolveToken returns the token protecting the admin API: supplied if set, otherwise a random one kept
// in dataDir, which must exist. A supplied token is never logged, and a generated one only when made.
func ResolveToken(dataDir, supplied string, log *slog.Logger) (string, error) {
	if supplied != "" {
		log.Info("Admin page is protected by ADMIN_TOKEN")
		return supplied, nil
	}
	file := filepath.Join(dataDir, tokenFile)
	stored, err := os.ReadFile(file)
	switch {
	case err == nil:
		if err := os.Chmod(file, 0o600); err != nil {
			log.Warn("Could not restrict file permissions", "file", file, "err", err)
		}
		if token := strings.TrimSpace(string(stored)); token != "" {
			log.Info("Admin token is stored in a file", "file", file)
			return token, nil
		}
	case !errors.Is(err, fs.ErrNotExist):
		return "", fmt.Errorf("reading the admin token: %w", err)
	}

	random := make([]byte, 32)
	rand.Read(random) // never fails
	token := base64.RawURLEncoding.EncodeToString(random)
	if err := writeToken(file, token); err != nil {
		return "", fmt.Errorf("saving the admin token: %w", err)
	}
	log.Warn("Generated a new admin token (logged only this once)", "token", logx.Unredacted(token), "file", file)
	return token, nil
}

// writeToken replaces the file with one which only its owner can read, from the moment it exists.
func writeToken(file, token string) error {
	tmp, err := os.CreateTemp(filepath.Dir(file), tokenFile+".*.tmp") // mode 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // nothing to remove once renamed
	_, err = tmp.WriteString(token + "\n")
	if err = errors.Join(err, tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), file)
}
