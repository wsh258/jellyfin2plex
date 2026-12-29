#!/usr/bin/env bash
# Runs the Go tools in Docker. Usage: ./dev.sh vet|test|build [go arguments]
#   test   go vet of everything, then go test -race with the arguments
# Packages are those arguments which start with "./"; without any, all of them. For example:
#   ./dev.sh test -count=1 -run TestKey ./internal/playback
#   ./dev.sh test -run '^$' -fuzz FuzzSplit -fuzztime 60s ./internal/playback
#   GO_IMAGE overrides the image (Debian-based: -race needs cgo).
set -euo pipefail

cd "$(dirname "$0")"
image=${GO_IMAGE:-golang:latest}

command=${1:-test}
[ $# -eq 0 ] || shift
case $command in
  vet) script='go vet "$@"' ;;
  test) script='go vet ./... && go test -race "$@"' ;;
  build) script='go build "$@"' ;;
  *) echo "usage: $0 vet|test|build [go arguments]" >&2; exit 2 ;;
esac

packages=
for arg; do
  case $arg in ./*) packages=1 ;; esac
done
[ -n "$packages" ] || set -- "$@" ./...

# The module uses only the standard library, so nothing needs the network.
exec docker run --rm --network none \
  --volume "$PWD:/src:ro" --volume jellyfin2plex-go-cache:/cache --workdir /src \
  --env GOCACHE=/cache/build --env GOMODCACHE=/cache/mod \
  --env GOTOOLCHAIN=local --env GOFLAGS=-buildvcs=false \
  "$image" sh -c "$script" dev "$@"
