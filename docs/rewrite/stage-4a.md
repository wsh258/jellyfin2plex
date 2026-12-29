# Stage 4a: decisions and direct play

**Read:** hand over of 3a, 3b. `src/plex/playback/{decision,sanitizeUrls}.ts`,
`src/plex/routes/playback.ts` lines 1-204 and 353-416, 468-785, 1266-1310. Tests: `tests/core.test.ts`
lines 236-312, 677-794, 2835-2871.

**Write:** `internal/playback/`, wiring.

**Do**
- The session object from PLAN.md, designed now for 4b and 4c: decision, protocol state, asset token tied
  to the access token that created it, one idle limit, one cleanup, bounded count.
- Port `decision.ts` rule for rule, with its tests as a table.
- Decision endpoint, direct play (HEAD, Range, client disconnect), ping, stop, sessions list.

**Done when:** `./dev.sh test` passes and `PROXY_DOCKERFILE=Dockerfile.go TESTS='direct play' ./e2e/run.sh` passes.

## Hand over

_Not started._
