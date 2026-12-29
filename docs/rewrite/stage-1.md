# Stage 1: skeleton

**Read:** hand over of 0. `src/config.ts`, `src/logger.ts`, `src/secureFile.ts`, `src/store.ts`,
`Dockerfile`, `.github/workflows/ci.yml`. Tests: `tests/core.test.ts` lines 1794-1960.

**Write:** `go.mod`, `dev.sh`, `cmd/`, `internal/{config,logx,store}/`, `Dockerfile.go`, CI job for Go.

**Do**
- `dev.sh`: runs `go vet`, `go test -race` or `go build` in the latest stable `golang` image, with a cache volume.
  (`-race` needs cgo, so use the Debian-based image.)
- Config per PLAN.md, failing at start-up if a required setting is missing.
- Logger on `log/slog` with the redaction of `logger.ts`, linear time on hostile input.
- Store: versioned state holding identifiers, claim, certificate, tokens, rating keys, sections and track
  choices. Private data directory and files.
- Image: static build, distroless `nonroot`, `healthcheck` subcommand, amd64 and arm64.
- `main`: serve `/identity` on `PLEX_PORT`, shut down promptly on SIGTERM.

**Done when:** `./dev.sh test` passes and the image starts with `--cap-drop ALL` and becomes healthy.

## Hand over

- `./dev.sh vet|test|build` covers `./cmd/... ./internal/...`: Go reads `Dockerfile.go` as source, so never `./...`.
- `config.Load(getenv)`; `LANIPs`, `IsPrivateIP` ported too. `logx.New`, `RedactText`, `Unredacted`; output is JSON.
- `store.Open`; `State()`/`Update()` hold claim, certificate (PEM included) and tokens; `Account.Token` set = claimed.
- Library data: `RatingKey`, `JellyfinID`, `SyncSections`, `TrackSelection`. `Close()` flushes.
- `cmd/.../main.go`: `run()` has a temporary `/identity` handler and `flag` (0/1 in XML) for 2a to replace.
- `healthcheck` uses plain HTTP on `PLEX_PORT`. `Dockerfile.go` takes build arg `GO_TAGS` (for 2b's `e2e`).
