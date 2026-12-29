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

_Not started._
