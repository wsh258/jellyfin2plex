# Build stage
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install
COPY src ./src
COPY tests ./tests
RUN npm run build

# Runtime stage
FROM node:22-alpine AS runtime
RUN apk add --no-cache ffmpeg tzdata ca-certificates
WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PLEX_PORT=32400 \
    ADMIN_PORT=32401 \
    TZ=Asia/Shanghai

COPY package.json ./
COPY --from=builder /app/dist/src ./dist/src

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 32400/tcp 32401/tcp 32414/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PLEX_PORT}/identity >/dev/null 2>&1 || exit 1

CMD ["node", "dist/src/index.js"]
