# Stage 2b: plex.tv and access

**Read:** hand over of 0 and 2a. `src/plex/auth.ts`, `src/plextv/{client,registrar,cert,csr}.ts`,
`handleEventSource` in `src/plex/routes/server.ts`. Tests: `tests/core.test.ts` lines 1014-1133,
2313-2510; `tests/security.test.ts` lines 260-297, 366-402.

**Write:** `internal/{auth,plextv}/`, wiring, `e2e/` changes so the Go image can be tested.

**Do**
- Claim with `PLEX_CLAIM`; unclaim; certificate request and renewal; publish to plex.tv; access list sync;
  owner token re-checks. PIN login functions too (stage 6 adds the page).
- Publishing needs library sections: take an interface that returns none until 3a.
- Access per PLAN.md. Keep the lookup rate limits, refusal cache, in-flight sharing and the guards
  against late answers after an unclaim. An unclaimed server refuses everything but `/identity`.
- Claim refuses to run when already claimed.
- Event stream, ending when its token is revoked.
- `-tags e2e` override for the plex.tv URLs; a test proving the normal build has none.
- `e2e/`: run the fake, claim through it, send a token with every request, and add auth tests in their own
  `auth.test.mjs`, which needs no library (no token,
  stranger, shared user, revoked token).

- `run.sh` already selects test files (`FILES=auth.test.mjs`); it still needs the fake started and a build argument
  for `-tags e2e` (`Dockerfile.go` takes `GO_TAGS`). Keep the `NEW CERTIFICATE REQUEST` label on the CSR.

**Done when:** `./dev.sh test` passes and `auth.test.mjs` passes through `./e2e/run.sh` against the Go image.

## Hand over

- `auth.New(st, registrar, log)` is the API's `Auth`; its `Watch(token)` returns a still-allowed check (for 4's session URLs).
- 3a: replace `plextv.NoLibraries{}` in `main`; `Sections(ctx)` is called at each publish (claim, start, 30 min).
- 5: hook presence into `Registrar.activate` and `Unclaim`; call `SyncSharedTokens` and `EnsureCertificate(true)`.
  The pubsub host list (`getPubsubServers`) is not ported.
- 6: `StartPINLogin`, `Status()` (holds the PIN), `Unclaim`; `ErrClaimed`/`ErrCancelled` for refusals.
- Tests use `plextv/plextvtest` (in-memory plex.tv) under `testing/synctest`.
- e2e with `Dockerfile.go`: claimed through the fake. Tests send `TOKENS.server`; `auth.test.mjs` leaves the share off
  (files run in parallel). The TypeScript image stays unclaimed.
- R2 left open, as in TypeScript: clients which never read responses are not dropped; a new share may get one 401 while
  a sync runs; a restart during a certificate request delays the next by 24h. 6: redact `Claim`/`StartPINLogin` errors.
