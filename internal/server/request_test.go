package server

import (
	"errors"
	"net/http"
	"slices"
	"testing"
	"time"
)

func TestParseTarget(t *testing.T) {
	for uri, path := range map[string]string{
		"/":                                  "/",
		"/identity":                          "/identity",
		"//identity":                         "//identity",
		"//elsewhere.invalid/index.html":     "//elsewhere.invalid/index.html",
		"http://elsewhere.invalid/identity":  "/identity",
		"HTTPS://elsewhere.invalid":          "/",
		"http://elsewhere.invalid?a=1":       "/",
		"/a/b/../c":                          "/a/c",
		"/a//../b":                           "/a/b",
		"/a/%2E%2e/b":                        "/b",
		"/a/./b/.":                           "/a/b/",
		"/a/b/..":                            "/a/",
		"/../../identity":                    "/identity",
		`/a\..\identity`:                     "/identity",
		"/genre/Sci%2FFi":                    "/genre/Sci%2FFi",
		"/genre/a\"b{c}":                     "/genre/a%22b%7Bc%7D",
		"/identity#fragment?x=%":             "/identity",
		"/video/:/transcode/universal/start": "/video/:/transcode/universal/start",
	} {
		got, err := ParseTarget(&http.Request{Method: "GET", RequestURI: uri, Host: "localhost"})
		if err != nil || got.Path != path {
			t.Errorf("%q: %q %v, want %q", uri, got.Path, err, path)
		}
	}
	for _, uri := range []string{"identity", "*", "", "/%", "/%zz", "/identity?x=%E0%A4", "/%ff",
		"http://", "http:///identity", "ftp://host/"} {
		if _, err := ParseTarget(&http.Request{Method: "GET", RequestURI: uri, Host: "localhost"}); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%q: %v", uri, err)
		}
	}

	got, err := ParseTarget(&http.Request{Method: "GET", Host: "localhost",
		RequestURI: "/?a=1+2&a=3&b=%26%3D;c=4&&d&uri=x%3Fy"})
	want := Query{{"a", "1 2"}, {"a", "3"}, {"b", "&=;c=4"}, {"d", ""}, {"uri", "x?y"}}
	if err != nil || !slices.Equal(got.Query, want) || got.Query.Get("a") != "1 2" || got.Query.Get("A") != "" {
		t.Errorf("%q %v", got.Query, err)
	}
}

func TestHostHeader(t *testing.T) {
	check := func(host string, major, minor int) error {
		_, err := ParseTarget(&http.Request{Method: "GET", RequestURI: "/", Host: host,
			ProtoMajor: major, ProtoMinor: minor})
		return err
	}
	for _, host := range []string{"localhost", "localhost:32400", "192.168.1.2:32400", "[::1]:80",
		"a-b.abcd.plex.direct:32400"} {
		if err := check(host, 1, 1); err != nil {
			t.Errorf("%q: %v", host, err)
		}
	}
	for _, host := range []string{"", "bad host", "[", "localhost:port", "localhost:65536", "user@localhost",
		"localhost/path", `a\b`, "a?b", "a#b", ":80"} {
		if check(host, 1, 1) == nil {
			t.Errorf("%q was accepted", host)
		}
	}
	if err := check("", 1, 0); err != nil {
		t.Error("HTTP/1.0 without a Host:", err)
	}
}

func TestSameOrigin(t *testing.T) {
	for _, c := range []struct {
		host, origin string
		want         bool
	}{
		{"192.168.1.2:32400", "http://192.168.1.2:32400", true},
		{"Server.local", "http://server.local:80", true},
		{"server.local:443", "https://server.local", true},
		{"192.168.1.2:32400", "https://evil.example", false},
		{"192.168.1.2:32400", "null", false},
		{"192.168.1.2:32400", "", false},
		{"", "http://", false},
		{"server.local:8080", "http://server.local", false},
	} {
		r := &http.Request{Host: c.host, Header: http.Header{"Origin": {c.origin}}}
		if SameOrigin(r) != c.want {
			t.Errorf("Host %q, Origin %q", c.host, c.origin)
		}
	}
	if !SameOrigin(&http.Request{Host: "a", Header: http.Header{}}) {
		t.Error("no Origin")
	}
}

func TestBuckets(t *testing.T) {
	limit := BucketLimit{Burst: 2, Refill: time.Second}
	now := time.Now()
	buckets := NewAddressBuckets(limit, 2)
	spend := func(address string) {
		b := buckets.Get(address, now)
		b.Left--
		buckets.Set(address, b)
	}
	spend("a")
	spend("a")
	spend("b")
	if buckets.Get("a", now).Left != 0 || buckets.Get("a", now.Add(time.Second)).Left != 1 ||
		buckets.Get("a", now.Add(time.Hour)).Left != 2 {
		t.Error("refill")
	}
	spend("a") // b is now the quietest
	spend("c")
	if buckets.Get("b", now).Left != 2 || buckets.Get("a", now).Left != -1 || len(buckets.byKey) != 2 {
		t.Error("eviction")
	}
}
