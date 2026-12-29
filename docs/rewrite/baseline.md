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

## Go version

Measured the same way at stage 7, over three runs of `STATS=1 ./e2e/run.sh`. Unlike the runs above, the
admin page was enabled and the root filesystem read-only.

| Measure | Value | Against TypeScript |
|---|---|---|
| Image size (`docker image inspect`) | 11.0 MB (10,959,949 bytes) | 93% smaller |
| Container memory, idle | 5.8 to 6.1 MiB | about 66% less |
| Container memory, peak under the end-to-end test | 20.6 to 20.8 MiB | 42 to 57% less |

The end-to-end test has grown since (it now also covers claiming and access), so the peaks are not
strictly like for like.
