package logx

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestRedactTextRemovesEachForm(t *testing.T) {
	for _, text := range []string{
		"GET http://jf.example:8096/a/b?X-Plex-Token=hunter2&x=1",
		"https://jf.example/a?x=1&x-plex-token=hunter2",
		"/a?token=hunter2",
		"/a?auth_token=hunter2",
		"/a?api_key=hunter2",
		"/a?ApiKey=hunter2",
		"/a?access_token=hunter2",
		"/a?j2pSig=hunter2",
		"/a?X-Amz-Signature=hunter2",
		"uri=http%3A%2F%2Fh%2F%3Ftoken%3Dhunter2",
		"uri=http%3A%2F%2Fh%2F%3Fa%3D1%26sig%3Dhunter2%26b%3D2",
		"url=http://h/p?sig=hunter2",
		"Authorization: Bearer hunter2",
		`Authorization: MediaBrowser Client="x", Token="hunter2"`,
		"Cookie: a=b; session=hunter2",
		"Set-Cookie: session=hunter2",
		"X-Emby-Token: hunter2",
		"sent Bearer hunter2hunter2",
		"https://user:hunter2@cdn.example/file",
		"code claim-hunter2abc refused",
		`{"AccessToken":"hunter2"}`,
		"<authentication-token>hunter2</authentication-token>",
		`<user authToken="hunter2"/>`,
		"/video/:/transcode/universal/session/hunter2/main.m3u8",
	} {
		safe := RedactText(text)
		if strings.Contains(safe, "hunter2") || !strings.Contains(safe, "REDACTED") {
			t.Errorf("%q became %q", text, safe)
		}
	}
}

func TestRedactTextKeepsTheRest(t *testing.T) {
	for in, want := range map[string]string{
		"https://jf.example/a?X-Plex-Token=hunter2&x=1": "https://jf.example/a?X-Plex-Token=REDACTED&x=1",
		"a%3Ftoken%3Dhunter2%26x%3D1":                   "a%3Ftoken%3DREDACTED%26x%3D1",
		"http://jf.example:8096/Items/abc?Limit=5":      "http://jf.example:8096/Items/abc?Limit=5",
		"exited early (code=1)":                         "exited early (code=1)",
		`Claim token must start with "claim-"`:          `Claim token must start with "claim-"`,
	} {
		if got := RedactText(in); got != want {
			t.Errorf("%q became %q, want %q", in, got, want)
		}
	}
}

func TestRedactTextStaysFastOnHostileInput(t *testing.T) {
	// Ten times the length must cost about ten times as long, not a hundred.
	cost := func(unit string, length int) time.Duration {
		text := strings.Repeat(unit, length/len(unit))
		started := time.Now()
		RedactText(text)
		return time.Since(started)
	}
	for _, unit := range []string{"a", "a.", "://", `"a`, "<a", "token=", "a%3D", "a%3D%26", `a-token":`, "Bearer ", "claim-", "cookie:\n"} {
		short, long := cost(unit, 20_000), cost(unit, 200_000)
		if long > 40*short+500*time.Millisecond {
			t.Errorf("%q: %v for 20k, %v for 200k", unit, short, long)
		}
	}
}

type creds struct {
	PlexToken string   `json:"t"`
	Tokens    []string `json:"sharedTokens"`
	HasToken  bool     `json:"hasToken"`
	URL       string
	hidden    string
}

func TestLoggerRedacts(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, slog.LevelInfo)
	loop := map[string]any{"plexToken": "hunter2"}
	loop["self"] = loop
	u, _ := url.Parse("http://u:hunter2@h/p?token=hunter2")
	err := fmt.Errorf("fetch http://h/?api_key=hunter2 failed: %w", errors.New("Cookie: hunter2"))

	log.With("token", "hunter2").WithGroup("g").Warn("at /a?token=hunter2",
		"err", err,
		"headers", http.Header{"Authorization": {"hunter2"}, "X-Emby-Token": {"hunter2"}},
		"nested", []any{map[string]any{"url": "http://u:hunter2@h/p", "error": err}},
		"loop", loop,
		"creds", &creds{PlexToken: "hunter2", Tokens: []string{"hunter2"}, HasToken: true, URL: "/?sig=hunter2", hidden: "hunter2"},
		"url", u,
		"urlValue", *u,
		"body", []byte("hunter2"),
		slog.Group("inner", slog.String("password", "hunter2")),
		slog.Group("secret", slog.String("x", "hunter2")),
	)

	line := buf.String()
	if strings.Contains(line, "hunter2") {
		t.Errorf("leaked: %s", line)
	}
	for _, want := range []string{`api_key=REDACTED failed`, `"hasToken":true`, `[7 bytes]`} {
		if !strings.Contains(line, want) {
			t.Errorf("missing %s in %s", want, line)
		}
	}
	if strings.Count(line, "\n") != 1 {
		t.Errorf("want one line: %q", line)
	}
}

func TestOnlyUnredactedValuesEscape(t *testing.T) {
	var buf bytes.Buffer
	New(&buf, slog.LevelInfo).Warn("new token",
		"token", Unredacted("readable-token"), "other", map[string]string{"token": "hunter2"})
	line := buf.String()
	if !strings.Contains(line, `"token":"readable-token"`) || strings.Contains(line, "hunter2") {
		t.Error(line)
	}
}

func TestLevel(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, slog.LevelWarn)
	log.Info("quiet")
	if buf.Len() != 0 {
		t.Error(buf.String())
	}
}
