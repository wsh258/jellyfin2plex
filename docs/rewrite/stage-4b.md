# Stage 4b: HLS and DASH

**Read:** hand over of 4a. `src/plex/playback/{jellyfinDash,fmp4Split}.ts`,
`src/plex/routes/playback.ts` lines 200-227, 417-467, 786-1265. Tests: `tests/core.test.ts`
lines 313-328, 537-635, 1268-1399, 2491-2510; `tests/security.test.ts` lines 366-386.

**Write:** `internal/playback/`, `internal/jellyfin/`.

**Do**
- HLS playlist rewrite with signed URLs and the allow-list of asset paths.
- fMP4 split (fuzz it: malformed boxes must not panic) and the DASH manifest, byte for byte where possible.
- Segment cache with a total byte limit across sessions; share in-flight fetches.
- Revoking the access token stops its session URLs. Idle sessions stop Jellyfin's encoding.

**Done when:** `./dev.sh test` passes and `PROXY_DOCKERFILE=Dockerfile.go TESTS='DASH|HLS' ./e2e/run.sh` passes.

## Hand over

_Not started._
