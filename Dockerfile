# Both stages are pinned to a Node minor and an Alpine release: a rebuild still picks up patch releases
# and rebuilt images, but never moves to a new minor or Alpine version by itself. The tag is not a
# digest, so it is not byte-for-byte reproducible. Raise it by hand, as the minor stops being updated.
# Build stage
FROM --platform=$BUILDPLATFORM node:22.24-alpine3.25 AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY tests ./tests
RUN npm run build

# Runtime stage
FROM node:22.24-alpine3.25 AS runtime
RUN apk add --no-cache tzdata ca-certificates su-exec
WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PLEX_PORT=32400 \
    ADMIN_PORT=32401 \
    TZ=UTC

COPY package.json ./
COPY --from=builder /app/dist/src ./dist/src

# A new named volume takes its ownership from this directory.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

EXPOSE 32400/tcp 32401/tcp 32414/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PLEX_PORT}/identity >/dev/null 2>&1 || exit 1

# There is deliberately no USER: the entrypoint starts as root to fix the ownership of DATA_DIR, then
# runs the service as "node".
COPY docker-entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "dist/src/index.js"]
