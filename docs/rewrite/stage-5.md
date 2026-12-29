# Stage 5: presence and discovery

**Read:** hand over of 2b. `src/plextv/{gdm,pubsub}.ts`, `detectLanIPs` in `src/config.ts`. Tests:
`tests/core.test.ts` lines 1134-1267, 1766-1793, 2347-2381; `tests/security.test.ts` lines 298-365.

**Write:** `internal/plextv/`, wiring, `e2e/`.

**Do**
- PubSub presence with backoff and idle timeout; sharing changes trigger an access list sync.
- GDM responder answering LAN addresses only.
- Add the pubsub connection to the fake, and an end-to-end check that removing a share revokes access.
  The pubsub host list gives only a hostname, so the `e2e` build needs an override to reach the plain-HTTP fake.

**Done when:** `./dev.sh test` and `PROXY_DOCKERFILE=Dockerfile.go ./e2e/run.sh` pass. `auth.test.mjs` already covers share
revocation and leaves the share off.

## Hand over

_Not started._
