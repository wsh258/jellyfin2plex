package config

import (
	"log/slog"
	"slices"
	"strings"
	"testing"
)

func env(values map[string]string) func(string) string {
	return func(name string) string { return values[name] }
}

func required() map[string]string {
	return map[string]string{
		"JELLYFIN_URL":      " http://jf:8096// ",
		"JELLYFIN_API_KEY":  "key",
		"JELLYFIN_USERNAME": "viewer",
	}
}

func TestLoadDefaults(t *testing.T) {
	c, err := Load(env(required()))
	if err != nil {
		t.Fatal(err)
	}
	if c.JellyfinURL != "http://jf:8096" || c.PlexServerName != "Jellyfin2Plex" || c.PlexPort != 32400 ||
		c.AdminPort != 32401 || c.AdvertisePort != 32400 || !c.EnableGDM || c.ASSSubtitleMode != ASSSidecar ||
		c.LogLevel != slog.LevelInfo || !strings.HasSuffix(c.DataDir, "/data") {
		t.Errorf("unexpected defaults: %+v", c)
	}
}

func TestLoadValues(t *testing.T) {
	values := required()
	for k, v := range map[string]string{
		"PLEX_PORT": "1234", "ADMIN_PORT": "0", "ENABLE_GDM": "No", "ASS_SUBTITLE_MODE": " BURN ",
		"LOG_LEVEL": "debug", "DATA_DIR": "/data", "ADVERTISE_PORT": "70000",
	} {
		values[k] = v
	}
	c, err := Load(env(values))
	if err != nil {
		t.Fatal(err)
	}
	if c.PlexPort != 1234 || c.AdminPort != 0 || c.EnableGDM || c.ASSSubtitleMode != ASSBurn ||
		c.LogLevel != slog.LevelDebug || c.DataDir != "/data" || c.AdvertisePort != 1234 {
		t.Errorf("unexpected values: %+v", c)
	}
}

func TestLoadRequiresSettings(t *testing.T) {
	for name := range required() {
		values := required()
		values[name] = "  "
		if _, err := Load(env(values)); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("without %s: %v", name, err)
		}
	}
}

func TestLANIPsPrefersAdvertised(t *testing.T) {
	got := LANIPs(" 10.0.0.2, ,10.0.0.3,10.0.0.2")
	if !slices.Equal(got, []string{"10.0.0.2", "10.0.0.3"}) {
		t.Errorf("got %v", got)
	}
}

func TestIsPrivateIP(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "::1", "localhost", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "::ffff:192.168.1.1"} {
		if !IsPrivateIP(ip) {
			t.Errorf("%s should be private", ip)
		}
	}
	for _, ip := range []string{"", "8.8.8.8", "100.64.0.1", "172.32.0.1", "fd00::1", "192.168.1", "nonsense"} {
		if IsPrivateIP(ip) {
			t.Errorf("%s should not be private", ip)
		}
	}
}
