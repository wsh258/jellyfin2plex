# Stage 3b: hubs, search and play queues

**Read:** hand over of 3a. `src/plex/routes/{hubs,playqueues}.ts`.

**Write:** `internal/library/`, wiring.

**Do:** home and section hubs, Continue Watching, both searches, play queues (bounded in number), empty
playlists.

**Done when:** `./dev.sh test` passes and `PROXY_DOCKERFILE=Dockerfile.go TESTS='library' ./e2e/run.sh` passes.

## Hand over

- Hubs and search are in `library/hubs.go`, play queues and empty playlists in `library/playqueues.go`.
- `l.watching` is Continue Watching; its Jellyfin answers are cached for 5s, so 4c must invalidate on writes.
- Search uses `Query` with no `ParentID`. Queues: 200 at most, in memory.
