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

- `plexapi.New(Options{...Auth,Sections,Transcodes})`. 2b: `Authenticate(ctx,token,ip)` replaces `RefuseAll` in `main`.
- Add routes before serving: `Handle(regexp, func(w, *Request) error)`, or `HandlePublic(regexp, h, "GET", "HEAD")`.
  First match wins (refresh and artwork before the item catch-all). `r.Match` is still encoded: `server.Decode`.
- Answer with `Send(w, r.Request, struct)`; `json:",omitzero"` keeps `[]`; items set `XMLName` from `ElementName`.
- Streams flush with `http.NewResponseController`. `server.Server` has `SetCertificate`, `HasRealCert` for 2b.
- Ported for 2b and 6: `server.SameOrigin`, `ParseTarget`, `AddressBuckets`, `Bucket.Refill` (caller locks).
- Left out: event stream (2b), `/status/sessions` (4a), `/playlists` and `/playQueues` (3b).
- e2e: `FILES=` picks test files; `transport.test.mjs` passes on Go now. `dev.sh` args also go to `go vet`,
  so `-count` or `-timeout` fail there.
