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

_Not started._
