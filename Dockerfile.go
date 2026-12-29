# The builder is pinned to a Go minor and a Debian release, the runtime to a Debian release: a rebuild
# picks up patch releases but never moves further by itself. Raise them by hand.
# The build runs on the build host and cross-compiles, so amd64 and arm64 need no emulation.
FROM --platform=$BUILDPLATFORM golang:1.27-trixie AS build
ARG TARGETOS
ARG TARGETARCH
# Build tags, for the end-to-end test.
ARG GO_TAGS=""
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOTOOLCHAIN=local \
    go build -trimpath -ldflags="-s -w" -tags="$GO_TAGS" -o /out/jellyfin2plex ./cmd/jellyfin2plex \
  && mkdir -p /out/root/data && chmod 0700 /out/root/data

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/jellyfin2plex /jellyfin2plex
# A new named volume takes its ownership and mode from this directory. Copying its parent keeps the mode.
COPY --from=build --chown=65532:65532 /out/root/ /

ENV DATA_DIR=/data
VOLUME ["/data"]

EXPOSE 32400/tcp 32401/tcp 32414/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/jellyfin2plex", "healthcheck"]

USER 65532:65532
ENTRYPOINT ["/jellyfin2plex"]
