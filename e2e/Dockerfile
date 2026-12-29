# The test client: Node to drive the proxy, ffmpeg to play what it serves, openssl for the fake plex.tv.
FROM node:22.24-alpine3.25
RUN apk add --no-cache ffmpeg openssl
WORKDIR /e2e
COPY *.mjs ./
USER node
