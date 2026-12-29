# Stage 4c: subtitles and watch state

**Read:** hand over of 4a, 4b. `src/plex/routes/playback.ts` lines 228-352 and 1311-1460,
`src/plex/routes/state.ts`, `src/jellyfin/client.ts` lines 605-680. Tests: `tests/core.test.ts`
lines 389-536, 795-932; `tests/security.test.ts` lines 179-259, 495-508.

**Write:** `internal/playback/`, `internal/jellyfin/`.

**Do**
- Subtitle format negotiation, cleaning (linear time, fuzzed) and size limit.
- Timeline, progress, scrobble, unscrobble, track selection. Keep the direct resume-position write:
  Jellyfin ignores playback reports made with an API key.

**Done when:** `./dev.sh test` passes and the whole `PROXY_DOCKERFILE=Dockerfile.go ./e2e/run.sh` passes.

## Hand over

_Not started._
