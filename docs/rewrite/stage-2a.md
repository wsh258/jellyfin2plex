# Stage 2a: server and responses

**Read:** hand over of 1. `src/net/*.ts`, `src/plex/serializer.ts`, `src/plex/router.ts`,
`src/plex/types.ts`, `src/plex/routes/server.ts`. Tests: `tests/core.test.ts` lines 47-153, 369-388,
1670-1765, 2619-2757.

**Write:** `internal/server/`, `internal/plexapi/`, wiring in `cmd/`, XML and TLS checks in `e2e/`.

**Do**
- HTTP and TLS on one port by peeking the first byte; certificate replaceable while running; self-signed
  until a real one exists. Keep every timeout and connection limit.
- Response structs and writer for XML and JSON, chosen as `serializer.ts` does. CORS as it does.
- Router: authentication is on by default and each public route says so. Until 2b, a stub refuses
  every token. Normalise paths as `router.ts` does; no redirects.
- Server routes: identity, root, providers, prefs, accounts, devices, profiles and the empty stubs.
  Event stream and sessions list wait for 2b and 4a.

**Done when:** `./dev.sh test` passes, including HTTP and HTTPS on one port and malformed requests.

## Hand over

_Not started._
