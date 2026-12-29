# Stage 0: freeze and harness

**Read:** `e2e/run.sh`, `e2e/setup.mjs`, `e2e/playback.test.mjs`, `e2e/Dockerfile`,
`src/plextv/client.ts` (the endpoints and response shapes only).

**Write:** `e2e/`, `docs/rewrite/baseline.md`.

**Do**
- Create a local tag `typescript-final` on `main`. Don't push it.
- `run.sh`: env vars for the proxy build (Dockerfile path), and `TESTS` passed to `--test-name-pattern`.
  Keep it working with the TypeScript image by default. Quieten passing output.
- `e2e/fakeplextv.mjs`: every endpoint in `client.ts`, over plain HTTP, with fixed tokens for the server,
  the owner, a shared user and a stranger. Certificate issue signs the CSR with a test CA (openssl).
  Include a self-test. The pubsub connection can wait for stage 5.
- Record in `baseline.md`: TypeScript image size, and container memory when idle and while the
  end-to-end test is transcoding (`docker stats`).

**Done when:** `./e2e/run.sh` passes, the fake's self-test passes and the baseline is filled in.

## Hand over

- Tag `typescript-final` is local. `run.sh`: `PROXY_DOCKERFILE`, `TESTS`, `STATS=1`, `KEEP=1`; readiness needs no shell.
- `run.sh` still runs only `playback.test.mjs`, unclaimed, with no fake and no build arguments: 2b adds these.
- Fake: `e2e/fakeplextv.mjs`, port `PORT` (80), one base URL for both hosts. `TOKENS` and `CLAIM_TOKEN` are exported.
- Test routes: `/test/ca.pem`, `/test/requests`, `POST /test/share?shared=0|1`. PINs approve on first poll.
- The CSR is labelled `NEW CERTIFICATE REQUEST` (as PMS does); keep that in Go.
- Pubsub list returns only a host name; stage 5 must work out how to reach the fake (port, no TLS).
