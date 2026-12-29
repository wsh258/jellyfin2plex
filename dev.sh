#!/usr/bin/env bash
# Runs the Go tools in Docker. Usage: ./dev.sh vet|test|build [go arguments]
#   test   go vet, then go test -race
#   GO_IMAGE overrides the image (Debian-based: -race needs cgo).
set -euo pipefail

cd "$(dirname "$0")"
image=${GO_IMAGE:-golang:latest}

command=${1:-test}
[ $# -eq 0 ] || shift
case $command in
  vet) script='go vet "$@"' ;;
  test) script='go vet "$@" && go test -race "$@"' ;;
  build) script='go build "$@"' ;;
  *) echo "usage: $0 vet|test|build [go arguments]" >&2; exit 2 ;;
esac

# The default is not ./..., which takes in the root directory, where Dockerfile.go looks like Go source.
[ $# -gt 0 ] || set -- ./cmd/... ./internal/...

# The module uses only the standard library, so nothing needs the network.
exec docker run --rm --network none \
  --volume "$PWD:/src:ro" --volume jellyfin2plex-go-cache:/cache --workdir /src \
  --env GOCACHE=/cache/build --env GOMODCACHE=/cache/mod \
  --env GOTOOLCHAIN=local --env GOFLAGS=-buildvcs=false \
  "$image" sh -c "$script" dev "$@"
