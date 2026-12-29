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

- `lib` (`library.New`) is made in `main`; add routes in `Register`. `plexapi.Options.Sections` now returns an error too.
- 3b: `Map(item, section, optionsFor(r))`, `mapAll`, `mapEach`, `list`, `MediaList`, `Hub`; `Refresh`, `sectionFor`, `latest`.
  `/hubs/metadata/{id}/related` is done. Add search to `jellyfin.Client` (`Query.SearchTerm` only searches one parent).
- 4: `library.ClassifyClient`, `StreamID`, `ParseStreamID`, `Normalize*`, `IsImageSubtitle`, `TicksToMs`. `Stream` and
  `Part` still need the decision fields. Call `jellyfin.CanAccess` before using the key on a client's ID.
- 4c: add the write calls to `jellyfin.Client`, then `Invalidate("/Users/", "/Shows/NextUp")`. Port the scrobble,
  timeline, stream and part cases of the TypeScript "client-supplied item IDs" test.
