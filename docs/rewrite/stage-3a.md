# Stage 3a: libraries and metadata

**Read:** hand over of 2a, 2b. `src/jellyfin/{client,types}.ts`, `src/plex/mapper.ts`,
`src/plex/routes/{library,metadata}.ts`. Tests: `tests/core.test.ts` lines 154-235, 1511-1599, 1943-2047.

**Write:** `internal/{jellyfin,library}/`, wiring.

**Do**
- Jellyfin client with its caching, limited to the calls in use. `JELLYFIN_USERNAME` must match; never
  substitute another user; warn if it is an administrator.
- Check client-supplied item IDs against that user before using the API key.
- Mapper, sections (including mixed-library split), metadata, children, images. Fake file paths as now.
- Give 2b's publisher the real sections.

**Done when:** `./dev.sh test` passes and `PROXY_DOCKERFILE=Dockerfile.go TESTS='library' ./e2e/run.sh` passes except search.

## Hand over

_Not started._
