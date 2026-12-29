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

- `internal/playback`: `p.resolve`, `p.tracks`, `p.decisionFor` (starts read `videoBitrate` first), `p.Sessions`.
  Session ID is `r.SessionID`, else `clientID-ratingKey`; `Key(id)` is what to send Jellyfin (no namespace).
- 4b: `AssetToken(id, itemID, r.Token)` after waiting on Jellyfin (false is 401), then `Attach(token, State)`;
  `Asset(token)` for the asset route (`HandlePublic`). `State.Close` stops encoding. Check `Chosen(...).RatingKey`.
  It also needs new calls in `internal/jellyfin` (see `video.go`), which its Write line omits.
- 4c: `Sessions.Playing`, `Activity`, `Unlist` (timeline stopped). The part route answers PUT/POST with 404 until then.
  Not ported, from `handleDecision`: the subtitle warm-up fetch (`playback.ts` 758-780) and the stored
  `parseSubtitleProfileFormat(r.ProfileExtra)`; add both (the latter to `Choice`).
- 6: `ASSSidecar` in `main` reads only the config; make it read the stored setting.
