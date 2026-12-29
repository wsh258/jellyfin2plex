// Package config reads the settings from the environment.
package config

import (
	"errors"
	"log/slog"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// The Plex Media Server versions which this service presents itself as.
const (
	ServerVersion = "1.43.4.10903-e5521bd8c"
	APIVersion    = "1.2.3"
)

// ASSSubtitleMode says how ASS subtitles reach the client.
type ASSSubtitleMode string

const (
	ASSSidecar ASSSubtitleMode = "sidecar"
	ASSBurn    ASSSubtitleMode = "burn"
)

// Config holds the settings.
type Config struct {
	JellyfinURL      string
	JellyfinAPIKey   string
	JellyfinUsername string
	PlexServerName   string
	PlexPort         int
	AdminPort        int // 0 disables the admin page
	AdvertiseIP      string
	AdvertisePort    int
	PlexClaim        string
	DataDir          string
	ASSSubtitleMode  ASSSubtitleMode
	EnableGDM        bool
	AdminToken       string
	LogLevel         slog.Level
}

// Load reads the settings through getenv (usually os.Getenv). A missing required setting is an error;
// an unreadable optional one takes its default.
func Load(getenv func(string) string) (Config, error) {
	get := func(name string) string { return strings.TrimSpace(getenv(name)) }
	or := func(value, fallback string) string {
		if value == "" {
			return fallback
		}
		return value
	}

	c := Config{
		JellyfinURL:      strings.TrimRight(get("JELLYFIN_URL"), "/"),
		JellyfinAPIKey:   get("JELLYFIN_API_KEY"),
		JellyfinUsername: get("JELLYFIN_USERNAME"),
		PlexServerName:   or(get("PLEX_SERVER_NAME"), "Jellyfin2Plex"),
		PlexPort:         PlexPort(getenv),
		AdminPort:        port(get("ADMIN_PORT"), 32401),
		AdvertiseIP:      get("ADVERTISE_IP"),
		PlexClaim:        get("PLEX_CLAIM"),
		ASSSubtitleMode:  ASSSidecar,
		EnableGDM:        boolean(get("ENABLE_GDM"), true),
		AdminToken:       get("ADMIN_TOKEN"),
		LogLevel:         logLevel(get("LOG_LEVEL")),
	}
	c.AdvertisePort = port(get("ADVERTISE_PORT"), c.PlexPort)
	if strings.EqualFold(get("ASS_SUBTITLE_MODE"), string(ASSBurn)) {
		c.ASSSubtitleMode = ASSBurn
	}

	var missing []string
	for _, required := range []struct{ name, value string }{
		{"JELLYFIN_URL", c.JellyfinURL},
		{"JELLYFIN_API_KEY", c.JellyfinAPIKey},
		{"JELLYFIN_USERNAME", c.JellyfinUsername},
	} {
		if required.value == "" {
			missing = append(missing, required.name)
		}
	}
	if len(missing) > 0 {
		return Config{}, errors.New("missing required settings: " + strings.Join(missing, ", "))
	}

	dir, err := filepath.Abs(or(get("DATA_DIR"), "./data"))
	if err != nil {
		return Config{}, err
	}
	c.DataDir = dir
	return c, nil
}

// PlexPort reads PLEX_PORT alone, for commands which need no other setting.
func PlexPort(getenv func(string) string) int {
	return port(strings.TrimSpace(getenv("PLEX_PORT")), 32400)
}

func port(value string, fallback int) int {
	n, err := strconv.Atoi(value)
	if err != nil || n < 0 || n > 65535 {
		return fallback
	}
	return n
}

func boolean(value string, fallback bool) bool {
	switch strings.ToLower(value) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	}
	return fallback
}

func logLevel(value string) slog.Level {
	switch strings.ToLower(value) {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	}
	return slog.LevelInfo
}

// Arch is the processor as Node.js named it, which is what clients and plex.tv have been told.
func Arch() string {
	if runtime.GOARCH == "amd64" {
		return "x64"
	}
	return runtime.GOARCH
}
