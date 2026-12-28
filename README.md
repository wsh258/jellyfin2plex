# Jellyfin2Plex

A reverse-proxy compatibility layer that exposes your existing **Jellyfin** library over the **Plex Media Server (PMS)** protocol, so the **official PS5 Plex app** and other Plex clients (Android, iOS, Apple TV, Infuse, Plex Web and more) can browse and play it seamlessly. It also ships with built-in virtual libraries for **Bilibili (web API)** and **aggregated live streaming (Douyu / Huya / Douyin)**, ready to use out of the box.

The project is written in **Node.js 22 + TypeScript** with **zero third-party npm runtime dependencies**. The image is lean and memory use is low, which makes it well suited to **OpenWrt / software routers / NAS / Linux Docker**.

> The protocol design and streaming implementation draw on the following open-source projects, with thanks:
> - [braedonsaunders/ether](https://github.com/braedonsaunders/ether) (Plex front-end protocol details, `plex.direct` registration, and the subtitle/playback decision mechanism)
> - [CKopoer/BiliSail](https://github.com/CKopoer/BiliSail) (approach to adapting the Bilibili web API, DASH, subtitles and cover art)
> - [xiaoyaocz/dart_simple_live](https://github.com/xiaoyaocz/dart_simple_live) (resolving Douyu / Huya / Douyin live streams and danmaku rooms)

---

## Contents

- [Core features](#core-features)
- [Playback, STRM and subtitle strategy](#playback-strm-and-subtitle-strategy)
- [Quick start (Docker Compose)](#quick-start-docker-compose)
- [PS5 connection and DNS troubleshooting](#ps5-connection-and-dns-troubleshooting)
- [Using Bilibili and aggregated live streaming](#using-bilibili-and-aggregated-live-streaming)
- [Web admin panel (Chinese)](#web-admin-panel-chinese)
- [Environment variables](#environment-variables)
- [Project layout and local development](#project-layout-and-local-development)
- [License](#license)

---

## Core features

### 1. Full Plex protocol and `plex.tv` compatibility
- **HTTP and HTTPS sniffed on a single port (`32400`)**: by inspecting the TLS ClientHello bytes, the same port serves both plaintext `http://` and encrypted `https://*.plex.direct`.
- **Complete `plex.tv` registration flow**:
  - Claim the server with a one-click **OAuth PIN login** in the admin panel, or automatically on first start via the `PLEX_CLAIM` environment variable;
  - Automatically requests and hot-reloads an officially issued `*.plex.direct` TLS certificate;
  - Keeps a PubSub SSE heartbeat connection open (so the PS5 and official clients consistently show the server as online) and publishes the LAN address automatically.
- **GDM LAN auto-discovery**: listens for and answers UDP `32414` broadcasts, so no manual configuration is needed.
- **Smart library mapping and security isolation**:
  - Jellyfin **mixed-content libraries** (no `CollectionType`, containing both movies and shows) are automatically split into separate Plex **movie** and **TV show** libraries;
  - Global search (combining results from Jellyfin, Bilibili and live rooms);
  - **Two-way sync of playback progress, On Deck / Continue Watching, and watched status (Scrobble)** with a chosen Jellyfin user;
  - `api_key` is stripped from every proxied playlist and segment URL, so **the Jellyfin API key is never leaked to clients**.

### 2. PS5 / Android / Web playback and the `.strm` remote direct-link engine
- **Direct Play first**: compatible containers and codecs (such as `MP4 + H.264/HEVC + AAC/AC3/EAC3`) play directly with no transcoding, with `Range` / `206 Partial Content` passed through.
- **Pure TypeScript ISO-BMFF (fMP4) demuxed DASH engine**: parses and splits the audio and video tracks from Jellyfin transcodes or FFmpeg output in real time, and generates a `start.mpd` with an RLE-compressed `<SegmentTimeline>`. This avoids the seek freezes of progressive streams and gives near-instant seeking on PS5.
- **Deep optimisation for `.strm` remote links**:
  - For `.strm` files without complete media stream information, the first access triggers a lightweight local `ffprobe` to detect the real codecs, resolution, bit depth, audio/subtitle tracks and duration. The result is cached in `/data/strm-probe.json` (with support for estimating a virtual file size, which improves client compatibility);
  - Three values of `STRM_MODE`: `jellyfin` (default), `proxy` (this service connects and forwards directly, refreshing the link automatically on 302), and `redirect` (returns a 302 redirect so the client connects directly);
  - **Avoids heavy Jellyfin 4K HDR transcoding (`-c:v copy`)**: when remote `.strm` media has an incompatible audio codec or container, the local FFmpeg repackages it without re-encoding the video (a full **VOD HLS** playlist with `#EXT-X-PLAYLIST-TYPE:VOD` + `#EXT-X-ENDLIST` on Android; demuxed **DASH** on PS5). It adds the `hvc1` tag for HEVC, generates accurate profile/level declarations (such as `hvc1.2.4.L153.B0` for 4K 10-bit and `hvc1.2.4.L120.B0` for 1080p 10-bit), injects `-output_ts_offset` to align timestamps when restarting after a seek, and never triggers server-side PGS image subtitle burn-in or bitrate reduction for remote `.strm` files.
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

### 4. Bilibili (regular web version; no TV premium membership)
- **Separate virtual library**: once enabled and logged in, a "哔哩哔哩" (Bilibili) library appears in Plex clients (the name is configurable). You can **log in by scanning a QR code, for use on PS5 and mobile** (no TV premium membership required), or import web cookies as a fallback.
- **Comprehensive web API support**:
  - Built-in **WBI request signing** and a video quality preference (`4K / 1080P60 / 1080P high bitrate / 1080P standard / 720P`);
  - Automatically prefers the most compatible H.264 / HEVC streams (avoiding AV1, which PS5/Web cannot easily direct play) and proxies them as DASH `SegmentBase`, so audio and video play directly without transcoding;
  - **Rich subcategories and personal lists**: "refresh home recommendations", "refresh followed updates", home recommendations, followed updates, popular, my favourites, watch later, watch history, and seven category zones: **animation / music / gaming / knowledge / tech / lifestyle / film and TV**;
  - **Multi-part video browsing and part selection**, **global search**, and real-time conversion of **Bilibili's own and AI-generated subtitles** into `SRT / VTT / ASS` soft subtitle tracks that Plex recognises;
  - **No cropping of landscape covers**: 16:9 video covers are scaled to width and padded to the standard portrait poster size (`/thumb/fit2`), so text at the left and right edges is not cut off on the Plex poster wall.

### 5. Aggregated live streaming (Douyu / Huya / Douyin, SimpleLive style)
- **Lightweight remuxing with no re-encoding**: resolves live streams from **Douyu, Huya** (Tars encoding + `antiCode` signature parsing) and **Douyin** (`a_bogus` signature + a default or custom `ttwid` cookie). The local FFmpeg repackages them without re-encoding (`-c copy`) for both **PS5 (fMP4 DASH)** and **Android/mobile (HLS)**. Child processes are cleaned up when playback stops, and memory and CPU use are very low.
- **Lobby navigation and personal follows**: includes "my follows (live now only)", popular streams on all three platforms and popular game categories (League of Legends / Hearthstone / Honor of Kings / console games / game streaming). Live rooms are included in global search, and in the admin panel you can search for streamers or paste a room number or link to follow with one click.

---

## Playback, STRM and subtitle strategy

| Scenario | PS5 / HTML TV | Plex Web | Android / iOS / Infuse |
| --- | --- | --- | --- |
| **Local compatible MP4 (`H.264/HEVC + AAC`)** | Direct Play | Direct Play or DASH, depending on codec | Direct Play |
| **Local MKV / incompatible audio or video** | Jellyfin hardware transcode → demuxed DASH (near-instant seeking) | Jellyfin transcode → DASH / HLS | Direct Play or local compatibility transcode |
| **`.strm` remote link (including 4K HDR)** | Local FFmpeg `-c:v copy` demuxed DASH (adds `hvc1` automatically; no PGS burn-in) | Lightweight local remux to DASH / HLS | Local FFmpeg `-c:v copy` full VOD HLS (seek at any time) |
| **Embedded SRT / TEXT subtitles** | SRT by default from `/transcode/universal/subtitles` (or as specified by `profileExtra`) | ASS by default (libjass rendering supported) | Demuxed from the container during Direct Play (no time spent on full-file extraction) |
| **Styled ASS / SSA subtitles** | `sidecar` cleaned SRT by default (optional `burn`) | `ASS` soft subtitles or server-side burn-in | Native clients keep ASS and render it directly |
| **PGS / VOBSUB image subtitles** | Local files are burned in on the server; skipped automatically for remote `.strm` to avoid crashes | Server-side burn-in | Decoded directly by native clients |
| **Bilibili videos and AI subtitles** | DASH `SegmentBase` proxy + soft subtitles | DASH proxy + soft subtitles | DASH / MP4 + soft subtitles |
| **Douyu / Huya / Douyin live** | Lightweight local FFmpeg remux to DASH | DASH / HLS | Lightweight local FFmpeg remux to HLS |

---

## Quick start (Docker Compose)

1. Clone the repository and copy the environment variable template:

```bash
git clone https://github.com/wsh258/jellyfin2plex.git
cd jellyfin2plex
cp .env.example .env
```

2. Edit `.env` and fill in the required `JELLYFIN_URL` (e.g. `http://192.168.1.100:8096`) and `JELLYFIN_API_KEY` (generate it in the Jellyfin dashboard under API Keys).

3. Build and start the container in the background:

```bash
docker compose up -d --build
```

> **Network modes**:
> - **Linux / software router / NAS (recommended)**: `docker-compose.yml` uses `network_mode: host` by default. This allows the host's LAN IP to be detected automatically, supports UDP `32414` GDM LAN discovery, and avoids the overhead of port forwarding.
> - **Windows / macOS Docker Desktop or bridge mode**: edit `docker-compose.yml`, comment out `network_mode: host` and uncomment `ports` (`32400/tcp`, `32401/tcp`, `32414/udp`). Also set `ADVERTISE_IP=your host's LAN IP` explicitly in `.env` (e.g. `192.168.1.100`).

> **Persistent data volume (`/data`)**: `docker-compose.yml` mounts `./data:/data` by default. It holds the claim state (`state.json`), rating key mappings (`idmap.json`), Bilibili login credentials (`bilibili.json`), the live follow list (`live.json`) and the `.strm` probe cache (`strm-probe.json`), so your configuration survives upgrading and rebuilding the container.

4. Open the admin panel and **claim the server with your Plex account** (required for PS5):
   - In a browser, go to `http://<host IP>:32401` (or `http://<host IP>:32400/jellyfin2plex`);
   - Click **「通过 Plex 账号一键登录认领 (OAuth PIN)」** (one-click claim with your Plex account), then sign in and authorise on the `app.plex.tv` page that opens;
   - Alternatively, get a `claim-xxxx` code from `https://plex.tv/claim` (valid for 4 minutes), then either enter it in the admin panel or set it as `PLEX_CLAIM` in `.env` and restart.

5. Wait about 15–30 seconds, then confirm in the admin panel that all three of these are green / ready:
   - **Claimed** (shows your Plex username)
   - **PubSub online** (`已连接`, connected)
   - **plex.direct certificate** (`已就绪 (*.xxxx.plex.direct)`, ready)

---

## PS5 connection and DNS troubleshooting

1. On the PS5, open the official **Plex app** and sign in to **the same Plex account**.
2. Find your server name (default `Jellyfin2Plex`) in the left navigation bar (or under `More`). Open it to browse and pin the movie and TV libraries, plus "哔哩哔哩" (Bilibili) and "聚合直播" (live streaming) if enabled.
3. **If the PS5 shows the server as "unreachable" or "Indirect"**:
   - In most cases your router has **DNS Rebinding Protection** turned on, which blocks `*.plex.direct` from resolving to private IPs (`192.168.x.x` / `10.x.x.x`).
   - **Fix**: add an exception for `plex.direct` in your router's DNS settings (for OpenWrt / AdGuard Home / dnsmasq, set `rebind-domain-ok=/plex.direct/`), or temporarily set the DNS in the PS5 network settings to `223.5.5.5` / `1.1.1.1` / `8.8.8.8`.
   - **Note for OpenWrt / iStoreOS / PassWall2**: if your software router has a plugin such as PassWall2 that runs its own `dnsmasq` instance on port `53`, changing only the UCI `dhcp.@dnsmasq[0]` may have no effect. Append `rebind-domain-ok=/plex.direct/` to `/etc/dnsmasq.conf` (and optionally `address=/your-plex.direct-domain/host-LAN-IP`), then restart PassWall2 / `dnsmasq`. If the PS5's default gateway/DNS points at your main router, make sure the **main router's DNS** also allows `plex.direct`.
4. Make sure the PS5 and the container are on the same LAN subnet, and that the host firewall allows TCP `32400` (and optionally UDP `32414`).

---

## Using Bilibili and aggregated live streaming

You can enable both from the admin panel without editing `.env` (although they can also be preset there):

- **Enable Bilibili**:
  1. In the "哔哩哔哩" (Bilibili) card of the admin panel, click **「扫码登录 B 站」** (log in to Bilibili by QR code), then scan and confirm with the Bilibili mobile app (pasting web cookies also works). After login, the "哔哩哔哩" library is enabled automatically and synced to `plex.tv`;
  2. Choose a default quality preference from the drop-down in the panel (up to 4K / 1080P60 and so on) and save;
  3. If the PS5 does not show the new section straight away, pull down to refresh in the left menu, or click 「刷新媒体库」 (refresh libraries) at the top right of the panel.
- **Enable aggregated live streaming**:
  1. In the "聚合直播" (live streaming) card of the admin panel, click **「启用直播库」** (enable live library);
  2. Search for streamers by keyword on each platform and click follow, or paste a Douyu / Huya / Douyin room number or live room link. If Douyin's anti-bot checks block you, enter a custom Douyin cookie in the panel (leave it blank to use the default guest `ttwid`);
  3. Changes are published to clients automatically after you add a follow or toggle the library. Open "聚合直播" to see "我的关注（正在直播）" (my follows, live now) and the popular sections for each platform.

---

## Web admin panel (Chinese)

The panel's interface is in Chinese. It listens on `http://<host IP>:32401` by default (and is also mounted at `http://<host IP>:32400/jellyfin2plex`; if `ADMIN_TOKEN` is set, actions require the admin password). It covers all day-to-day administration:

- **Plex claim and connection status**: one-click OAuth PIN claim, manual `claim-` claim, republishing the LAN connection, manually requesting or refreshing the `*.plex.direct` certificate, and viewing the PubSub heartbeat and GDM status.
- **Source server and library management**: view the Jellyfin server version and currently bound user, and refresh all Jellyfin, Bilibili and live library sections with one click.
- **Playback and subtitle settings**: switch the global ASS subtitle mode on the fly (`sidecar` soft subtitles without burn-in / `burn` server-side burn-in), view and clear the `.strm` `ffprobe` probe cache, and check that `ffmpeg` is available.
- **Bilibili and live streaming management**: QR code login / cookie management / logout, changing the default quality, searching live rooms across platforms, adding and removing followed streamers, and seeing who is live.
- **Active session status**: view connected clients and details of the library `sectionId` and type mappings.

---

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `JELLYFIN_URL` | **Required** | Jellyfin server address, e.g. `http://192.168.1.100:8096` |
| `JELLYFIN_API_KEY` | **Required** | API key created in the Jellyfin dashboard |
| `JELLYFIN_USER_ID` | First administrator | UUID of the Jellyfin user to map (playback history syncs to this user) |
| `JELLYFIN_USERNAME` | First administrator | Username of the Jellyfin user to map (used when `JELLYFIN_USER_ID` is not set) |
| `PLEX_SERVER_NAME` | `Jellyfin2Plex` | Server name shown in Plex clients |
| `PLEX_PORT` | `32400` | Plex protocol port (serves both HTTP and HTTPS) |
| `ADMIN_PORT` | `32401` | Standalone admin panel HTTP port; set to `0` to disable it (access only via `:32400/jellyfin2plex`) |
| `ADVERTISE_IP` | Auto-detected | LAN IP reported to `plex.tv` (recommended for multiple network interfaces, Docker bridge mode or cross-subnet setups; comma-separated for several) |
| `ADVERTISE_PORT` | Same as `PLEX_PORT` | Port reported to `plex.tv` |
| `PLEX_CLAIM` | Empty | `claim-xxxx` code for automatic claiming on first start (valid for 4 minutes; you can instead claim via OAuth login in the admin panel after startup) |
| `DATA_DIR` | `./data` | Persistent data directory (always mounted at `/data` in Docker deployments) |
| `TRANSCODE_DIR` | `jellyfin2plex-transcode` in the system temp directory | Temporary directory for FFmpeg segments and remux cache (cleaned up automatically when playback ends or on idle timeout) |
| `STRM_MODE` | `jellyfin` | Connection mode for `.strm` remote files: `jellyfin` / `proxy` / `redirect` |
| `ASS_SUBTITLE_MODE` | `sidecar` | ASS/SSA subtitle handling: `sidecar` (convert to external SRT without burn-in, recommended) / `burn` (server-side burn-in) |
| `ENABLE_PLEX_TV` | `true` | Enable `plex.tv` registration, PubSub online presence and `plex.direct` certificate requests |
| `ENABLE_GDM` | `true` | Enable GDM LAN broadcast auto-discovery on UDP `32414` |
| `ALLOW_UNAUTHENTICATED_LAN` | `false` | Allow access from the LAN without a Plex token (recommended for local debugging only; keep `false` for PS5 use) |
| `ENABLE_BILIBILI` | `false` | Enable the Bilibili virtual library (also enabled automatically after QR code login in the admin panel) |
| `BILIBILI_SECTION_NAME` | `哔哩哔哩` | Display name of the Bilibili virtual library in Plex |
| `ENABLE_LIVE` | `false` | Enable the aggregated live streaming virtual library (can also be turned on in the admin panel) |
| `LIVE_SECTION_NAME` | `聚合直播` | Display name of the live streaming virtual library in Plex |
| `ADMIN_TOKEN` | Empty | Optional admin panel password (if empty, no password is checked on the LAN) |
| `LOG_LEVEL` | `info` | Log level: `debug` / `info` / `warn` / `error` |

---

## Project layout and local development

```text
src/
├── admin/          # Embedded Chinese web admin panel and status/action API
├── bilibili/       # Bilibili web client, WBI signing, QR codes, DASH, AI subtitles and width-adaptive posters
├── jellyfin/       # Jellyfin API wrapper, library sync and mixed-library splitting
├── live/           # Douyu / Huya / Douyin resolvers and lightweight FFmpeg remux manager
├── net/            # Single-port HTTP/HTTPS server
├── plex/
│   ├── playback/   # Playback decision engine, ISO-BMFF demuxed DASH, VOD HLS, STRM ffprobe
│   └── routes/     # Plex routes (libraries, metadata, Hubs/search, PlayQueue, progress sync, playback and subtitles)
├── plextv/         # plex.tv account claiming, CSR/TLS certificate requests, PubSub heartbeat, GDM LAN discovery
├── config.ts       # Loading and parsing of environment variables and .env
└── store.ts        # Persistent storage in /data (state, ID mappings, track selection memory, virtual libraries)
tests/              # Unit tests using Node's built-in test runner
```

### Local development and testing

Requires **Node.js >= 22.0.0** (some media tool tests need `ffmpeg` / `ffprobe` installed on the system for local verification):

```bash
npm install
npm run build
npm test
```

Start the development or production server:

```bash
npm run dev   # Runs TypeScript natively with Node 22
npm start     # Runs the compiled output, dist/src/index.js
```

Every push to `main` and every pull request triggers GitHub Actions CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), which runs `npm test`.

---

## License

This project is open source under the [MIT License](LICENSE).
