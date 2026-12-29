# Baseline: the TypeScript version

Measured 2026-12-29 at tag `typescript-final`, on x86_64 (WSL2) with Jellyfin 12.4.

| Measure | Value |
|---|---|
| Image size (`docker image inspect`) | 165.5 MB (165,489,136 bytes) |
| Container memory, idle | 17.5 to 17.7 MiB |
| Container memory, peak under the end-to-end test | 36 to 48 MiB |

Memory is the `docker stats` figure over three runs of `STATS=1 ./e2e/run.sh`. Idle is read 10 seconds
after start-up, before any request but `/identity`. The peak covers the whole test run, transcoding
included. Jellyfin does the transcoding, and the test films last 30 seconds, so the peak is a short
sample: compare like with like, not with real playback.
