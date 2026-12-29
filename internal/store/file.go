package store

import (
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
)

const (
	stateFile   = "state.json"
	privateMode = 0o600
	tmpPattern  = stateFile + ".*.tmp"
)

// chmod is replaced by tests.
var chmod = os.Chmod

// ensurePrivateDir creates the directory for its owner only. The mode of an existing one is left alone.
func ensurePrivateDir(dir string) error {
	if _, err := os.Stat(dir); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return err
	}
	return os.MkdirAll(dir, 0o700)
}

// tighten restricts the state file to its owner and removes temporary files left by an interrupted
// write. Failure (e.g. a filesystem without modes) is not fatal.
func tighten(dir string, log *slog.Logger) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		log.Warn("Could not list the data directory", "dir", dir, "err", err)
		return
	}
	for _, entry := range entries {
		file := filepath.Join(dir, entry.Name())
		if entry.Name() == stateFile {
			if err := chmod(file, privateMode); err != nil {
				log.Warn("Could not restrict file permissions", "file", file, "err", err)
			}
		} else if stale, _ := filepath.Match(tmpPattern, entry.Name()); stale {
			if err := os.Remove(file); err != nil {
				log.Warn("Could not delete a file which may hold credentials", "file", file, "err", err)
			}
		}
	}
}

// writePrivateFile atomically replaces a file with one which only its owner can read, from the moment
// it exists.
func writePrivateFile(file string, data []byte) (err error) {
	// CreateTemp makes a new file with mode 0600.
	tmp, err := os.CreateTemp(filepath.Dir(file), tmpPattern)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			tmp.Close()
			os.Remove(tmp.Name())
		}
	}()
	if _, err = tmp.Write(data); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), file)
}
