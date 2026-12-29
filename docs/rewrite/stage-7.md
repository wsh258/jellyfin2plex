# Stage 7: harden and switch over

**Read:** every hand over, `baseline.md`, `README.md`, `docker-compose.yml`, `.env.example`, CI.

**Write:** anything outside `internal/` needed for the switch; small fixes inside it.

**Do**
- `dev.sh` passes extra arguments to `go vet` too, so `-fuzz` and `-count` fail: fix that first.
- Run fuzz targets and `-race`; compare the test names in `tests/` with the Go tests and list real gaps.
- Measure image size and memory as in `baseline.md`, and record both.
- Delete `src/`, `tests/`, npm and TypeScript files and the old Dockerfile and entrypoint; rename
  `Dockerfile.go`. The `e2e/` client stays in Node, in its test container only.
- Rewrite README, compose file, `.env.example` and CI for Go.

**Done when:** tests and end-to-end pass on Jellyfin 10.11 and 12.4, and no release file needs Node.

## Hand over

- TypeScript, npm files, old Dockerfile and entrypoint are deleted (tag `typescript-final`); `Dockerfile.go` is `Dockerfile`.
- Tests, both fuzz targets (90s each) and e2e on 10.11.11 and 12.4 pass. Sizes are in `baseline.md`.
- Compose now uses a named volume, no capabilities and a read-only root; e2e runs the same way, admin page on.
- Untested: admin.js in a browser, GDM on a real LAN and source port 0, pubsub ending on unclaim, malformed
  requests on the admin port, SIGTERM in Go tests (`docker stop` checked by hand).
- Not run: GitHub Actions, the arm64 build, `docker compose` (not installed here).
