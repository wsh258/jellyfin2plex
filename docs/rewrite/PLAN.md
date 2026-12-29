# Go rewrite plan

Rewrite jellyfin2plex in Go to cut memory use and image size, ease maintenance and drop Node.

## How to work a stage

1. Read this file and your `stage-*.md`. Read the **Hand over** section of the stages it names.
2. Read only the files listed under **Read**. Search for a symbol if needed; don't browse.
3. Write only what's under **Write**, plus your status row and **Hand over** (10 lines at most).
4. Meet **Done when**, then commit on `rewrite/go`. Don't push.
5. If a brief is wrong or can't be met, say so and stop. Don't widen the scope.

One agent per stage, in order. No subagents.

## Decisions

- **Branch:** everything on `rewrite/go`. TypeScript (`src/`, `tests/`) is frozen: the reference, never edited.
- **Dependencies:** Go standard library only.
- **No compatibility** with old data, settings or installs. All Plex clients stay supported.
- **One Jellyfin user** for all Plex access. `JELLYFIN_USERNAME` is required; no administrator fallback.
- **No owner/shared distinction:** any allowed user sees and controls every session.
- **No tokenless access.** Every route needs a valid Plex token except `/identity`, CORS preflights
  and session asset URLs (which carry their own unguessable token).
- **Allowed tokens:** the server's, those on the plex.tv access list, and ones plex.tv says are the owner's.
- **Removed:** `ENABLE_PLEX_TV`, `JELLYFIN_USER_ID`, `.env` loading, `POST /myplex/claim`.
- **Settings:** `JELLYFIN_URL`, `JELLYFIN_API_KEY`, `JELLYFIN_USERNAME`, `PLEX_SERVER_NAME`, `PLEX_PORT`,
  `ADMIN_PORT`, `ADVERTISE_IP`, `ADVERTISE_PORT`, `PLEX_CLAIM`, `DATA_DIR`, `ASS_SUBTITLE_MODE`,
  `ENABLE_GDM`, `ADMIN_TOKEN`, `LOG_LEVEL`.
- **Fake plex.tv:** only binaries built with `-tags e2e` can override the plex.tv URLs.

## Design

- One playback **session** object (decision, HLS/DASH state, asset token) with one idle limit and one cleanup.
- Typed response structs with `xml` and `json` tags, no dynamic maps.
- One versioned state file, written atomically with mode 0600.
- Bounded DASH cache with a total byte limit; stream rather than buffer where possible.
- Static binary in a distroless image, non-root, no shell, no added capabilities.
- **Keep the client-facing behaviour:** playback decisions, DASH/fMP4 handling and client quirks. Copy them
  exactly, odd as they may look. PS5 can't be tested.

## Security rules

Keep the limits, timeouts and redaction of the TypeScript. Never log tokens or queries. Never send the
Jellyfin API key or server file paths to a client. Treat client input and media content as hostile.
Port the security tests each brief names; `git log --grep 'fix(security)'` explains why they exist.

## Layout

`cmd/jellyfin2plex/`, `internal/{config,logx,store,server,plexapi,auth,plextv,jellyfin,library,playback,admin}/`.
Run the end-to-end test against Go with `PROXY_DOCKERFILE=Dockerfile.go ./e2e/run.sh`.
Go runs only in Docker, through `./dev.sh` (created in stage 1). Keep command output short: failures
and the last lines of logs only.

## Stages

| Stage | Brief | Model, effort | Status |
|---|---|---|---|
| 0 Freeze and harness | [stage-0](stage-0.md) | Sonnet, medium | done |
| 1 Skeleton | [stage-1](stage-1.md) | Sonnet, medium | done |
| 2a Server and responses | [stage-2a](stage-2a.md) | Sonnet, high | done |
| 2b plex.tv and access | [stage-2b](stage-2b.md) | Sonnet, high | done |
| R2 Review of stage 2 | [review](review.md) | Opus | done |
| 3a Libraries and metadata | [stage-3a](stage-3a.md) | Sonnet, medium | done |
| 3b Hubs, search, queues | [stage-3b](stage-3b.md) | Sonnet, medium | done |
| 4a Decisions and direct play | [stage-4a](stage-4a.md) | Sonnet, high | done |
| 4b HLS and DASH | [stage-4b](stage-4b.md) | Sonnet, high | done |
| 4c Subtitles and watch state | [stage-4c](stage-4c.md) | Sonnet, high | done |
| R4 Review of stage 4 | [review](review.md) | Opus | done |
| 5 Presence and discovery | [stage-5](stage-5.md) | Sonnet, medium | done |
| 6 Admin page | [stage-6](stage-6.md) | Sonnet, medium | done |
| 7 Harden and switch over | [stage-7](stage-7.md) | Sonnet, medium | todo |

After R4, the user checks playback with Plex Web on a real account.
