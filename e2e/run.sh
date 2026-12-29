#!/usr/bin/env bash
# End-to-end test: generated media, a real Jellyfin, the proxy image and a scripted Plex client.
# Needs only Docker. Set JELLYFIN_IMAGE to test another Jellyfin version, and KEEP=1 to leave
# everything running afterwards.
set -euo pipefail

cd "$(dirname "$0")/.."
JELLYFIN_IMAGE=${JELLYFIN_IMAGE:-jellyfin/jellyfin:12.4}
PROXY_IMAGE=jellyfin2plex:e2e
RUNNER_IMAGE=jellyfin2plex-e2e-runner
id=j2p-e2e-$$
network=$id
media=$id-media
jellyfin=$id-jellyfin
proxy=$id-proxy

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for container in "$proxy" "$jellyfin"; do
      echo "--- last log lines of $container ---"
      docker logs --tail 60 "$container" 2>&1 || true
    done
  fi
  if [ "${KEEP:-}" = 1 ]; then
    echo "Left running: $proxy, $jellyfin (network $network, volume $media)"
  else
    docker rm --force --volumes "$proxy" "$jellyfin" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    docker volume rm "$media" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "== Building images"
docker build --quiet --tag "$PROXY_IMAGE" . >/dev/null
docker build --quiet --tag "$RUNNER_IMAGE" e2e >/dev/null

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

echo "== Starting jellyfin2plex"
# The capabilities are those docker-compose.yml grants.
docker run --detach --name "$proxy" --network "$network" --network-alias jellyfin2plex \
  --security-opt no-new-privileges:true --cap-drop ALL --cap-add CHOWN --cap-add SETGID --cap-add SETUID \
  --env JELLYFIN_URL=http://jellyfin:8096 --env JELLYFIN_API_KEY="$api_key" --env JELLYFIN_USERNAME=viewer \
  --env ENABLE_PLEX_TV=false --env ENABLE_GDM=false --env ADMIN_PORT=0 \
  "$PROXY_IMAGE" >/dev/null
for _ in $(seq 30); do
  docker exec "$proxy" wget -qO /dev/null http://127.0.0.1:32400/identity 2>/dev/null && break
  sleep 1
done

echo "== Running tests"
docker run --rm --network "$network" \
  --env PLEX_URL=http://jellyfin2plex:32400 --env JELLYFIN_URL=http://jellyfin:8096 \
  --env API_KEY="$api_key" --env USER_ID="$user_id" \
  "$RUNNER_IMAGE" node --test --test-reporter=spec playback.test.mjs
