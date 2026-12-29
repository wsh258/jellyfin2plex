# Jellyfin2Plex

A reverse-proxy compatibility layer that exposes your existing **Jellyfin** library over the **Plex Media Server (PMS)** protocol, so the **official PS5 Plex app** and other Plex clients (Android, iOS, Apple TV, Infuse, Plex Web and more) can browse and play it seamlessly.

It is written in **Go** using only the standard library, and ships as a single static binary in a distroless image (about 11 MB), which suits **OpenWrt / software routers / NAS / Linux Docker**.

This is a fork of [wsh258/jellyfin2plex](https://github.com/wsh258/jellyfin2plex).

> The protocol design and streaming implementation draw on the following open-source projects, with thanks:
> - [braedonsaunders/ether](https://github.com/braedonsaunders/ether) (Plex front-end protocol details, `plex.direct` registration, and the subtitle/playback decision mechanism)

---

## Contents

- [Core features](#core-features)
- [Quick start (Docker Compose)](#quick-start-docker-compose)
- [Environment variables](#environment-variables)
- [Playback and subtitle strategy](#playback-and-subtitle-strategy)
- [PS5 connection and DNS troubleshooting](#ps5-connection-and-dns-troubleshooting)
- [Access and the Jellyfin user](#access-and-the-jellyfin-user)
- [Web admin panel](#web-admin-panel)
- [What is sent to plex.tv](#what-is-sent-to-plextv)
- [Project layout and local development](#project-layout-and-local-development)
- [License](#license)

---

## Core features

### 1. Full Plex protocol and `plex.tv` compatibility
- **HTTP and HTTPS sniffed on a single port (`32400`)**: by inspecting the TLS ClientHello bytes, the same port serves both plaintext `http://` and encrypted `https://*.plex.direct`.
- **Complete `plex.tv` registration flow**:
  - Claim the server with a **Plex PIN login** in the admin panel, or automatically on first start via the `PLEX_CLAIM` environment variable;
  - Automatically requests and hot-reloads an officially issued `*.plex.direct` TLS certificate;
  - Keeps a PubSub SSE heartbeat connection open (so the PS5 and official clients consistently show the server as online) and publishes the LAN address automatically.
- **GDM LAN auto-discovery**: listens for and answers UDP `32414` broadcasts from LAN addresses, so no manual configuration is needed.
- **Smart library mapping and security isolation**:
  - Jellyfin **mixed-content libraries** (no `CollectionType`, containing both movies and shows) are automatically split into separate Plex **movie** and **TV show** libraries;
  - Global search across Jellyfin libraries;
  - **Two-way sync of playback progress, On Deck / Continue Watching, and watched status (Scrobble)** with a chosen Jellyfin user;
  - `api_key` is stripped from every proxied playlist and segment URL, so **the Jellyfin API key is never leaked to clients**.

### 2. PS5 / Android / Web playback
- **Direct Play first**: compatible containers and codecs (such as `MP4 + H.264/HEVC + AAC/AC3/EAC3`) play directly with no transcoding, with `Range` / `206 Partial Content` passed through.
- **ISO-BMFF (fMP4) demuxed DASH engine**: parses and splits the audio and video tracks from Jellyfin transcodes in real time, and generates a `start.mpd` with an RLE-compressed `<SegmentTimeline>`. This avoids the seek freezes of progressive streams and gives near-instant seeking on PS5.
- **Legacy container and codec support**: full mapping of the `rm`/`rmvb`, `flv`, `asf`/`wmv`, `mpeg` and `ogg` containers, with codecs that clients do not support (such as `rv40`/`rv30`/`cook`) automatically routed to the transcoding path.

### 3. Cross-device subtitle compatibility engine
- **Universal subtitle endpoints for PS5 / HTML TV / Plex Web (`/video/:/transcode/universal/subtitles` and `/subtitles/:/transcode/universal/start`)**:
  - The output format is negotiated in this order: the `format` query parameter → the `X-Plex-Client-Profile-Extra` (`type=subtitleProfile`) from the request or saved session → the client default (`ASS` for Plex Web, `SRT` for PS5 and other HTML TVs);
  - Returns Plex-standard MIME types (`application/x-subrip; charset=utf-8`, `text/x-ssa; charset=utf-8`, `text/vtt; charset=utf-8`) with `Cache-Control: no-store`;
  - When returning WebVTT, strips the non-standard `Region:` header lines and `region:`/`line:XX%` cue settings that come with Jellyfin's `Stream.vtt`, so that strict VTT parsers render correctly.
- **Zero-delay embedded subtitles on native Android / Infuse clients**:
  - The external fetch `key` of embedded text subtitles is hidden from native clients, so they demux the subtitles straight from the container. This avoids timeouts from Jellyfin's full-file subtitle extraction, which can take tens of seconds;
  - When a video has both external and embedded subtitles, the number of preceding external tracks is subtracted to correct the embedded subtitle's `containerIndex`.
- **Two modes for styled ASS / SSA subtitles (`ASS_SUBTITLE_MODE`)**:
  - `sidecar` (default, recommended): converts ASS/SSA to external SRT/VTT soft subtitles without transcoding. It strips `{\...}` styling tags, turns `\N`/`\n` into line breaks and `\h` into spaces, greatly reducing CPU load on software routers and avoiding errors when burning into high-bitrate HEVC;
  - `burn`: burns the ASS subtitles in on the server, preserving complex typesetting and positioning effects (supports Jellyfin CJK fonts; the host needs a reasonable amount of encoding power).

---

## Quick start (Docker Compose)

1. In a new, empty directory, create a Compose file (for example `compose.yaml`) like this:

```yaml
services:
  jellyfin2plex:
    image: ghcr.io/sam-truscott/jellyfin2plex:latest
    container_name: jellyfin2plex
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    network_mode: host
    environment:
      JELLYFIN_URL: http://192.168.1.100:8096
      JELLYFIN_API_KEY: your_jellyfin_api_key_here
      JELLYFIN_USERNAME: plex
      PLEX_SERVER_NAME: Jellyfin2Plex
    volumes:
      - data:/data
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

volumes:
  data:
```

2. Set `JELLYFIN_URL` to your Jellyfin server, `JELLYFIN_API_KEY` to a key generated in the Jellyfin dashboard under API Keys, and `JELLYFIN_USERNAME` to the user to act as. All three are required. Any of the other [environment variables](#environment-variables) can be added under `environment`.

3. Start the container:

```bash
docker compose up -d
```

> **Image**: CI publishes `ghcr.io/sam-truscott/jellyfin2plex` for `amd64` and `arm64` from `main`, once the tests pass. To build from source instead, clone this repository and run `docker build -t ghcr.io/sam-truscott/jellyfin2plex:latest .` before `docker compose up -d`.

> **Network modes**:
> - **Linux / software router / NAS (recommended)**: the example uses `network_mode: host`. This allows the host's LAN IP to be detected automatically, supports UDP `32414` GDM LAN discovery, and avoids the overhead of port forwarding.
> - **Windows / macOS Docker Desktop or bridge mode**: replace `network_mode: host` with `ports: ["32400:32400/tcp", "32401:32401/tcp", "32414:32414/udp"]`. Also set `ADVERTISE_IP` under `environment` to your host's LAN IP (e.g. `192.168.1.100`).

> **Data (`/data`)**: it holds `state.json` (the claim, certificate, known tokens and library ID mappings) and the generated `admin-token`, both readable by their owner only. The service runs as uid and gid 65532 and never changes ownership. A new named volume, as above, is set up for it. To mount a host directory instead (`./data:/data`), first run `mkdir data && sudo chown 65532:65532 data && sudo chmod 700 data`. The ports must be 1024 or higher with host networking.

> **Coming from the TypeScript version**: nothing is carried over. Start with an empty data directory, remove `cap_add` and `user` from your Compose file, set `JELLYFIN_USERNAME`, and claim the server again (delete the old server from your Plex account). The last TypeScript version is tagged `typescript-final`.

4. Open the admin panel and **claim the server with your Plex account** (required for PS5):
   - In a browser, go to `http://<host IP>:32401`;
   - Enter the admin token when asked. It is `ADMIN_TOKEN` if you set it; otherwise a random token is generated on first start, printed once in the log and saved to `/data/admin-token`. The image has no shell, so to read the file copy it out: `docker compose cp jellyfin2plex:/data/admin-token - | tar -xO`;
   - Click **Claim with Plex login**, then sign in and authorise on the `app.plex.tv` page that opens;
   - Alternatively, get a `claim-xxxx` code from `https://plex.tv/claim` (valid for 4 minutes), then set it as `PLEX_CLAIM` under `environment` and run `docker compose up -d` again.

5. Wait about 15–30 seconds, then confirm in the admin panel that the server is shown as claimed, the PubSub connection as up and the `plex.direct` certificate as ready.

---

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `JELLYFIN_URL` | **Required** | Jellyfin server address, e.g. `http://192.168.1.100:8096` |
| `JELLYFIN_API_KEY` | **Required** | API key created in the Jellyfin dashboard |
| `JELLYFIN_USERNAME` | **Required** | The Jellyfin user that all Plex access acts as. See [Access and the Jellyfin user](#access-and-the-jellyfin-user) |
| `PLEX_SERVER_NAME` | `Jellyfin2Plex` | Server name shown in Plex clients |
| `PLEX_PORT` | `32400` | Plex protocol port (serves both HTTP and HTTPS) |
| `ADMIN_PORT` | `32401` | Standalone admin panel HTTP port; set to `0` to disable the panel |
| `ADVERTISE_IP` | Auto-detected | LAN IP reported to `plex.tv` (recommended for multiple network interfaces, Docker bridge mode or cross-subnet setups; comma-separated for several) |
| `ADVERTISE_PORT` | Same as `PLEX_PORT` | Port reported to `plex.tv` |
| `PLEX_CLAIM` | Empty | `claim-xxxx` code for claiming on first start (valid for 4 minutes; or claim from the admin panel) |
| `DATA_DIR` | `./data` (`/data` in the image) | Persistent data directory |
| `ASS_SUBTITLE_MODE` | `sidecar` | ASS/SSA subtitle handling: `sidecar` (convert to external SRT without burn-in, recommended) / `burn` (server-side burn-in) |
| `ENABLE_GDM` | `true` | Enable GDM LAN broadcast auto-discovery on UDP `32414` |
| `ADMIN_TOKEN` | Empty | Admin panel token (if empty, a random one is generated and saved to `DATA_DIR/admin-token`) |
| `LOG_LEVEL` | `info` | Log level: `debug` / `info` / `warn` / `error` |

---

## `.strm` files

`.strm` files are not specifically supported. Such an item is handled like any other, using only what Jellyfin reports about it, and all streaming and transcoding goes through Jellyfin. If Jellyfin has no stream information or duration for it, playback may fail or start in the wrong mode.

---

## Playback and subtitle strategy

| Scenario | PS5 / HTML TV | Plex Web | Android / iOS / Infuse |
| --- | --- | --- | --- |
| **Local compatible MP4 (`H.264/HEVC + AAC`)** | Direct Play | Direct Play or DASH, depending on codec | Direct Play |
| **Local MKV / incompatible audio or video** | Jellyfin hardware transcode → demuxed DASH (near-instant seeking) | Jellyfin transcode → DASH / HLS | Direct Play or local compatibility transcode |
| **Embedded SRT / TEXT subtitles** | SRT by default from `/transcode/universal/subtitles` (or as specified by `profileExtra`) | ASS by default (libjass rendering supported) | Demuxed from the container during Direct Play (no time spent on full-file extraction) |
| **Styled ASS / SSA subtitles** | `sidecar` cleaned SRT by default (optional `burn`) | `ASS` soft subtitles or server-side burn-in | Native clients keep ASS and render it directly |
| **PGS / VOBSUB image subtitles** | Server-side burn-in | Server-side burn-in | Decoded directly by native clients |

---

## PS5 connection and DNS troubleshooting

1. On the PS5, open the official **Plex app** and sign in to **the same Plex account**.
2. Find your server name (default `Jellyfin2Plex`) in the left navigation bar (or under `More`). Open it to browse and pin the movie and TV libraries.
3. **If the PS5 shows the server as "unreachable" or "Indirect"**:
   - In most cases your router has **DNS Rebinding Protection** turned on, which blocks `*.plex.direct` from resolving to private IPs (`192.168.x.x` / `10.x.x.x`).
   - **Fix**: add an exception for `plex.direct` in your router's DNS settings (for OpenWrt / AdGuard Home / dnsmasq, set `rebind-domain-ok=/plex.direct/`), or temporarily set the DNS in the PS5 network settings to `223.5.5.5` / `1.1.1.1` / `8.8.8.8`.
   - **Note for OpenWrt / iStoreOS / PassWall2**: if your software router has a plugin such as PassWall2 that runs its own `dnsmasq` instance on port `53`, changing only the UCI `dhcp.@dnsmasq[0]` may have no effect. Append `rebind-domain-ok=/plex.direct/` to `/etc/dnsmasq.conf` (and optionally `address=/your-plex.direct-domain/host-LAN-IP`), then restart PassWall2 / `dnsmasq`. If the PS5's default gateway/DNS points at your main router, make sure the **main router's DNS** also allows `plex.direct`.
4. Make sure the PS5 and the container are on the same LAN subnet, and that the host firewall allows TCP `32400` (and optionally UDP `32414`).

---

## Access and the Jellyfin user

All Plex access acts as **one Jellyfin user**, `JELLYFIN_USERNAME`: everyone sees that user's libraries and shares its watch history. There is no distinction between the owner and people you share with: anyone let in can see and control every playback session.

- Create a dedicated non-admin user in Jellyfin and give it access to only the libraries you want to serve. A warning is logged if the chosen user is an administrator.
- A name which matches no Jellyfin user is an error. Another user is never substituted; the service keeps running and tries again on later requests.

**Every request needs a Plex token**, on the LAN too, except `/identity`, CORS preflights and the stream URLs below. The tokens let in are the server's own, those on the server's plex.tv access list, and ones `plex.tv` says are the owner's. **Until the server is claimed nobody is let in.** If `plex.tv` cannot be reached, stored tokens keep working and new ones are refused. When you stop sharing, access ends at the next successful fetch of the access list: when Plex reports the change, and otherwise within 30 minutes.

The notification stream an app keeps open (`/:/eventsource/notifications`) is ended within about 20 seconds of its token being revoked.

---

## Web admin panel

The panel listens on `http://<host IP>:32401` by default. It is served only on `ADMIN_PORT`, never on the Plex port. It claims (with a Plex login) and unclaims the server, and shows the state of the Plex and Jellyfin sides, the mapped libraries and the current playback sessions. Settings are changed through the environment only.

**The admin API always requires a token.** Set `ADMIN_TOKEN`, or leave it empty to have a random one generated in `DATA_DIR/admin-token` and reused on later starts. To replace a generated token, delete that file and restart. Scripts send it as `Authorization: Bearer <token>` or `X-Admin-Token: <token>`; `POST` requests must also send `Content-Type: application/json`, and cross-origin requests are refused. Wrong tokens are limited to 10 at once and then one every 6 seconds for each client address; beyond that the address gets `429` whatever it sends. Clients behind one reverse proxy or Docker NAT share that allowance. If you use a reverse proxy, it must pass the original `Host` header through. The panel itself is plain HTTP, so do not expose it to the internet.

A claimed server cannot be claimed again. To move it to another Plex account, use **Unclaim server**, then claim it as before.

**Stream URLs work without a Plex token**, because some native players omit it on segment requests. Instead, each URL carries a random per-session token, and Jellyfin HLS URLs are also signed, so only the exact URLs handed out in a playlist can be fetched (`GET` and `HEAD` only). They stop working after 30 minutes of inactivity, and as soon as the Plex token they were issued to is revoked. A response which is already being sent, such as a direct play download, is not cut off. Treat them as secrets.

**Server paths stay on the server.** The file name reported to Plex clients is a made-up one (`/media/<rating key>.<extension>`).

**Logs are redacted.** Known token parameters and headers, URL credentials, claim codes and session tokens are replaced with `REDACTED`. The one exception is a newly generated admin token, which is logged once so that you can read it. Redaction cannot recognise every secret, so check a log before sharing it.

---

## Connection limits

So that stalled or hostile clients cannot tie up the service, a connection to the Plex port is closed if:

- it sends nothing for 15 seconds after connecting, or has not finished its TLS handshake and request headers within 30 seconds;
- a request body has not arrived 60 seconds after its headers;
- it is idle for about a minute between requests, or has not sent the headers of its next request about 95 seconds after the previous response.

A response which is being sent is never timed out, so long direct plays and paused players are unaffected. The Plex port accepts 512 connections at once and the admin port 64; further ones are refused. There is no per-address limit, as clients behind Docker NAT or a reverse proxy can share one address, so someone who keeps reconnecting can still fill the Plex port. Do not rely on these limits as protection for a server exposed to the internet.

---

## What is sent to plex.tv

Nothing is sent until the server is claimed. As with any connection, Plex also sees your public IP address.

**Every HTTPS API request** carries identifying headers: product (`Plex Media Server`), the emulated server version, the machine identifier, the server name, `Linux` as device and platform, and the CPU architecture. Login requests made by the panel instead send `Jellyfin2Plex` `1.0.0`, a separate random client identifier, the server name followed by `Setup`, `Web`, and the operating system. The PubSub stream sends only the product and machine identifier headers.

| What | Data | When |
| --- | --- | --- |
| Claiming | The claim code, then the new server token to look up the owner's account. With a PIN login, a PIN is created and checked, and your account token is used to fetch a claim code | When you claim. The PIN is checked every 2 seconds for up to 5 minutes |
| Publishing | Server token, machine identifier, LAN addresses and port, server name, version, and each library's number, name, type and UUID | On claiming, at start-up, every 30 minutes, and after a new certificate |
| Access list | Server token and machine identifier, to fetch the tokens allowed to use the server | On claiming, at start-up, every 30 minutes, when PubSub reports a sharing or Plex Home change and, when an unknown token arrives (at most every 15 seconds). Never more than one request at a time |
| Token checks | **The token presented by a client**, sent to `servers.plex.tv` to ask whose it is. This includes invalid tokens sent by anyone who can reach the server | When a claimed server receives a token it has not stored, of at most 4096 characters. A refusal is remembered for 60 seconds (5 if `plex.tv` could not answer). Lookups are limited to 10 at once and then one every 3 seconds for each client address, and 60 at once and then one a second in total; beyond that a token is refused without being remembered, so a later attempt can succeed. Clients behind one proxy or NAT share an address. |
| Owner device re-checks | **Each stored owner device token**, sent to `servers.plex.tv` to ask whether it is still the owner's | At start-up and every 30 minutes, for tokens not confirmed in the last 24 hours: one at a time, at most 5 each time, stopping at the first which gets no answer |
| Certificate | Server token, machine identifier and a signing request for `*.<hash>.plex.direct` containing the public key. **The private key never leaves the server** | On claiming, then when the certificate is missing or has under 30 days left (checked at start-up and every 30 minutes, at most one attempt a day). The result is polled every 3 seconds for up to 90 seconds |
| PubSub connection | Server token, to fetch the list of PubSub hosts; then a connection to one of them with the owner's account number, the machine identifier and the server token | Kept open while claimed; reconnects after between 5 seconds and 5 minutes |

---

## Project layout and local development

```text
cmd/jellyfin2plex/   # Start-up and the healthcheck command
internal/
├── admin/           # Admin page and its API
├── auth/            # Which Plex tokens are let in
├── config/          # Settings from the environment
├── jellyfin/        # Jellyfin API client
├── library/         # Libraries, metadata, images, hubs, search and play queues
├── logx/            # Redacting logger
├── playback/        # Playback decisions and sessions, DASH and HLS, subtitles and watch state
├── plexapi/         # Plex routes and responses
├── plextv/          # plex.tv claiming, certificates, publishing, PubSub and GDM discovery
├── server/          # HTTP and HTTPS on one port, with limits
└── store/           # The state file
e2e/                 # End-to-end test against a real Jellyfin server
```

### Development and testing

Only Docker is needed. `dev.sh` runs the Go tools in a container:

```bash
./dev.sh test                 # go vet, then all tests with the race detector
./dev.sh test -count=1 -run TestKey ./internal/playback
./dev.sh test -run '^$' -fuzz FuzzSplit -fuzztime 60s ./internal/playback
./dev.sh vet
./dev.sh build
```

#### End-to-end test

`./e2e/run.sh` generates a few short videos, sets up a real Jellyfin server with them, starts the image built from this checkout and drives it with a scripted client which identifies itself as the PS5, web and Android apps. It covers claiming, access and sharing against a fake `plex.tv`, the admin page's files and token check, browsing and search, direct play, DASH and HLS conversion (decoded with ffmpeg), seeking, subtitles and watch state. The test client is written in Node.js and runs only in its own container. The test never contacts the real `plex.tv`, and it is no substitute for trying a real Plex app.

Set `JELLYFIN_IMAGE` to try another Jellyfin version (`JELLYFIN_IMAGE=jellyfin/jellyfin:10.11.11 ./e2e/run.sh`), or `KEEP=1` to leave the containers running afterwards.

Every push to `main` and every pull request runs CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)): the Go tests, the image build for both architectures and the end-to-end test against Jellyfin 10.11 and 12.4.

---

## License

This project is open source under the [MIT License](LICENSE).
