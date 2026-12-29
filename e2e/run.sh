#!/usr/bin/env bash
# End-to-end test: generated media, a real Jellyfin, the proxy image and a scripted Plex client.
# Needs only Docker. Optional settings:
#   JELLYFIN_IMAGE    another Jellyfin version to test against
#   PROXY_DOCKERFILE  the Dockerfile of the proxy under test
#   TESTS             a --test-name-pattern, to run only the matching suites and tests
#   FILES             the test files to run
# A proxy built from Dockerfile.go gets the "e2e" build tag, a fake plex.tv and a claim through it.
#   STATS=1           report the proxy's image size and memory use, idle and under test
#   KEEP=1            leave everything running afterwards
set -euo pipefail

cd "$(dirname "$0")/.."
JELLYFIN_IMAGE=${JELLYFIN_IMAGE:-jellyfin/jellyfin:12.4}
PROXY_DOCKERFILE=${PROXY_DOCKERFILE:-Dockerfile}
# The TypeScript image cannot be pointed at the fake plex.tv, so it stays unclaimed and tokens are ignored.
go=
default_files='transport.test.mjs playback.test.mjs'
if [ "$(basename "$PROXY_DOCKERFILE")" = Dockerfile.go ]; then
  go=1
  default_files="auth.test.mjs $default_files"
fi
FILES=${FILES:-$default_files}
PROXY_IMAGE=jellyfin2plex:e2e
RUNNER_IMAGE=jellyfin2plex-e2e-runner
id=j2p-e2e-$$
network=$id
media=$id-media
jellyfin=$id-jellyfin
proxy=$id-proxy
plextv=$id-plextv
stats_pid=
stats_file=

cleanup() {
  status=$?
  if [ -n "$stats_pid" ]; then kill "$stats_pid" 2>/dev/null || true; fi
  if [ -n "$stats_file" ]; then rm -f "$stats_file"; fi
  if [ "$status" -ne 0 ]; then
    for container in "$proxy" "$jellyfin" ${go:+"$plextv"}; do
      echo "--- last log lines of $container ---"
      docker logs --tail 60 "$container" 2>&1 || true
    done
  fi
  if [ "${KEEP:-}" = 1 ]; then
    echo "Left running: $proxy, $jellyfin${go:+, $plextv} (network $network, volume $media)"
  else
    docker rm --force --volumes "$proxy" "$jellyfin" "$plextv" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    docker volume rm "$media" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "== Building images"
docker build --quiet --file "$PROXY_DOCKERFILE" ${go:+--build-arg GO_TAGS=e2e} --tag "$PROXY_IMAGE" . >/dev/null
docker build --quiet --tag "$RUNNER_IMAGE" e2e >/dev/null

# Runs a command in the test container, printing its output only if it fails.
quietly() {
  local output
  if ! output=$("$@" 2>&1); then
    tail -n 80 <<<"$output"
    return 1
  fi
}
quietly docker run --rm --network none "$RUNNER_IMAGE" node --test fakeplextv.test.mjs

echo "== Generating media"
docker volume create "$media" >/dev/null
docker run --rm --interactive --volume "$media:/media" --entrypoint sh "$JELLYFIN_IMAGE" -s < e2e/media.sh

# No route out: the test must not depend on, or talk to, plex.tv or any metadata provider.
docker network create --internal "$network" >/dev/null

echo "== Setting up Jellyfin ($JELLYFIN_IMAGE)"
docker run --detach --name "$jellyfin" --network "$network" --network-alias jellyfin \
  --volume "$media:/media:ro" "$JELLYFIN_IMAGE" >/dev/null
setup=$(docker run --rm --network "$network" --env JELLYFIN_URL=http://jellyfin:8096 "$RUNNER_IMAGE" node setup.mjs)
api_key=$(sed -n 's/^API_KEY=//p' <<<"$setup")
user_id=$(sed -n 's/^USER_ID=//p' <<<"$setup")

proxy_env=(--env ENABLE_PLEX_TV=false)
if [ -n "$go" ]; then
  docker run --detach --name "$plextv" --network "$network" --network-alias plextv --env PORT=8080 \
    "$RUNNER_IMAGE" node fakeplextv.mjs >/dev/null
  quietly docker run --rm --network "$network" "$RUNNER_IMAGE" node -e '
    const deadline = Date.now() + 30_000;
    const poll = () => fetch("http://plextv:8080/test/ca.pem", { signal: AbortSignal.timeout(2000) })
      .catch((err) => { if (Date.now() > deadline) throw err; setTimeout(poll, 500); });
    poll();
  '
  proxy_env=(--env PLEX_CLAIM=claim-fake-owner --env E2E_PLEX_TV_URL=http://plextv:8080)
fi

echo "== Starting jellyfin2plex"
# The capabilities are those docker-compose.yml grants.
docker run --detach --name "$proxy" --network "$network" --network-alias jellyfin2plex \
  --security-opt no-new-privileges:true --cap-drop ALL --cap-add CHOWN --cap-add SETGID --cap-add SETUID \
  --env JELLYFIN_URL=http://jellyfin:8096 --env JELLYFIN_API_KEY="$api_key" --env JELLYFIN_USERNAME=viewer \
  "${proxy_env[@]}" --env ENABLE_GDM=false --env ADMIN_PORT=0 \
  "$PROXY_IMAGE" >/dev/null
# Asked from outside: the proxy's image need not have a shell or wget.
# shellcheck disable=SC2016
quietly docker run --rm --network "$network" --env CLAIMED="$go" "$RUNNER_IMAGE" node -e '
  const deadline = Date.now() + 30_000;
  const poll = () => fetch("http://jellyfin2plex:32400/identity", { signal: AbortSignal.timeout(2000) })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (process.env.CLAIMED && !(await res.text()).includes("claimed=\"1\"")) throw new Error("not claimed");
    })
    .catch((err) => { if (Date.now() > deadline) throw err; setTimeout(poll, 500); });
  poll();
'

# The memory column of "docker stats", as MiB, one figure per line.
mib() {
  sed -nE 's/^.*[^0-9.]([0-9.]+)(B|KiB|MiB|GiB) \/.*$/\1 \2/p' |
    awk '{ f["B"]=1/1048576; f["KiB"]=1/1024; f["MiB"]=1; f["GiB"]=1024; printf "%.1f\n", $1 * f[$2] }'
}
if [ "${STATS:-}" = 1 ]; then
  sleep 10
  idle=$(docker stats --no-stream --format 'mem {{.MemUsage}}' "$proxy" | mib)
  stats_file=$(mktemp)
  docker stats --format 'mem {{.MemUsage}}' "$proxy" >"$stats_file" &
  stats_pid=$!
  sleep 2
fi

echo "== Running tests"
if ! output=$(docker run --rm --network "$network" \
  --env PLEX_URL=http://jellyfin2plex:32400 --env JELLYFIN_URL=http://jellyfin:8096 \
  --env API_KEY="$api_key" --env USER_ID="$user_id" --env PLEXTV_URL=http://plextv:8080 \
  "$RUNNER_IMAGE" node --test --test-reporter=spec ${TESTS:+"--test-name-pattern=$TESTS"} $FILES 2>&1); then
  tail -n 80 <<<"$output"
  exit 1
fi
grep -E '^. (tests|suites|pass|fail|skipped) ' <<<"$output"
# A pattern which matches nothing would otherwise pass. Every test here is in a suite.
if grep -qE '^. suites 0$' <<<"$output"; then
  echo "No test matched TESTS=${TESTS:-}"
  exit 1
fi

if [ "${STATS:-}" = 1 ]; then
  sleep 1
  size=$(docker image inspect --format '{{.Size}}' "$PROXY_IMAGE")
  echo "Image size: $size bytes"
  echo "Memory idle: $idle MiB"
  echo "Memory peak under test: $(mib <"$stats_file" | sort -n | tail -n 1) MiB"
fi
