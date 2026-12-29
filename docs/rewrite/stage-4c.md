# Stage 4c: subtitles and watch state

**Read:** hand over of 4a, 4b. `src/plex/routes/playback.ts` lines 228-352 and 1311-1460,
`src/plex/routes/state.ts`, `src/jellyfin/client.ts` lines 605-680. Tests: `tests/core.test.ts`
lines 389-536, 795-932; `tests/security.test.ts` lines 179-259, 495-508.

**Write:** `internal/playback/`, `internal/jellyfin/`.

Also read `src/plex/routes/playback.ts` lines 758-780 and port the subtitle warm-up and stored subtitle
profile format that 4a left out. PUT/POST on parts (404 since 4a) is track selection.

**Do**
- Subtitle format negotiation, cleaning (linear time, fuzzed) and size limit.
- Timeline, progress, scrobble, unscrobble, track selection. Keep the direct resume-position write:
  Jellyfin ignores playback reports made with an API key.

**Done when:** `./dev.sh test` passes and the whole `PROXY_DOCKERFILE=Dockerfile.go ./e2e/run.sh` passes.

## Hand over

- `internal/playback`: `subtitles.go` (negotiation, cleaning, both routes, warm-up), `state.go` (timeline,
  scrobble, track selection), `report.go`. `internal/jellyfin/state.go` holds the new calls.
- Unlike the TypeScript, timeline reports are sent in order for each session by a bounded background sender
  which keeps only the latest waiting position; warm-ups are limited to 4 at once. No wiring changed.
- `FuzzCleanSubtitle` was run for 45 s with `go test` in Docker directly (`dev.sh` cannot take `-fuzz`).
- R4 checked against Jellyfin 12.4: it stops an encoding 1 to 2 minutes after the last request, so the 30 minute
  idle limit costs no transcoding. Its playlist URIs are relative, also with a base URL or behind a proxy.
- R4 left open: a direct play response already being sent outlives a withdrawn token (as in the TypeScript); segments
  being fetched or sent, up to 128 MiB each, are outside the cache's limit, which only allowed clients can exploit.
