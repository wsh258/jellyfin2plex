# The test client: Node to drive the proxy, ffmpeg to play what it serves.
FROM node:22.24-alpine3.25
RUN apk add --no-cache ffmpeg
WORKDIR /e2e
COPY setup.mjs playback.test.mjs ./
USER node
