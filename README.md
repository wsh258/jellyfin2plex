# Jellyfin2Plex

A reverse-proxy compatibility layer that exposes your existing **Jellyfin** library over the **Plex Media Server (PMS)** protocol, so the **official PS5 Plex app** and other Plex clients (Android, iOS, Apple TV, Infuse, Plex Web and more) can browse and play it seamlessly.

The project is written in **Node.js 22 + TypeScript** with **zero third-party npm runtime dependencies**. The image is lean and memory use is low, which makes it well suited to **OpenWrt / software routers / NAS / Linux Docker**.

This is a fork of [wsh258/jellyfin2plex](https://github.com/wsh258/jellyfin2plex).

> The protocol design and streaming implementation draw on the following open-source projects, with thanks:
> - [braedonsaunders/ether](https://github.com/braedonsaunders/ether) (Plex front-end protocol details, `plex.direct` registration, and the subtitle/playback decision mechanism)

---

## Contents

- [Core features](#core-features)
- [Playback, STRM and subtitle strategy](#playback-strm-and-subtitle-strategy)
- [Quick start (Docker Compose)](#quick-start-docker-compose)
- [PS5 connection and DNS troubleshooting](#ps5-connection-and-dns-troubleshooting)
- [Sharing and the Jellyfin user](#sharing-and-the-jellyfin-user)
- [Web admin panel](#web-admin-panel)
- [Turning plex.tv off](#turning-plextv-off)
- [What is sent to plex.tv](#what-is-sent-to-plextv)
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
- **GDM LAN auto-discovery**: listens for and answers UDP `32414` broadcasts from LAN addresses, so no manual configuration is needed.
- **Smart library mapping and security isolation**:
  - Jellyfin **mixed-content libraries** (no `CollectionType`, containing both movies and shows) are automatically split into separate Plex **movie** and **TV show** libraries;
  - Global search across Jellyfin libraries;
  - **Two-way sync of playback progress, On Deck / Continue Watching, and watched status (Scrobble)** with a chosen Jellyfin user;
  - `api_key` is stripped from every proxied playlist and segment URL, so **the Jellyfin API key is never leaked to clients**.

### 2. PS5 / Android / Web playback and the `.strm` remote direct-link engine
- **Direct Play first**: compatible containers and codecs (such as `MP4 + H.264/HEVC + AAC/AC3/EAC3`) play directly with no transcoding, with `Range` / `206 Partial Content` passed through.
- **Pure TypeScript ISO-BMFF (fMP4) demuxed DASH engine**: parses and splits the audio and video tracks from Jellyfin transcodes or FFmpeg output in real time, and generates a `start.mpd` with an RLE-compressed `<SegmentTimeline>`. This avoids the seek freezes of progressive streams and gives near-instant seeking on PS5.
- **Deep optimisation for `.strm` remote links**:
  - For `.strm` files without complete media stream information, the first access triggers a lightweight local `ffprobe` to detect the real codecs, resolution, bit depth, audio/subtitle tracks and duration. The result is cached in `/data/strm-probe.json` (with support for estimating a virtual file size, which improves client compatibility);
  - Three values of `STRM_MODE`: `jellyfin` (default), `proxy` (this service connects and forwards directly, refreshing the link automatically on 302), and `redirect` (returns a 302 redirect so the client connects directly. **This reveals the URL, including any credentials or signature in it, to every client that can play the item**, people the server is shared with included; use `jellyfin` or `proxy` if the URL must stay private);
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

---

## Quick start (Docker Compose)

1. Clone the repository and copy the environment variable template:

```bash
git clone https://github.com/sam-truscott/jellyfin2plex.git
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

> **Persistent data volume (`/data`)**: `docker-compose.yml` mounts `./data:/data` by default. It holds the claim state (`state.json`), rating key mappings (`idmap.json`), the `.strm` probe cache (`strm-probe.json`) and the generated admin token (`admin-token`), so your configuration survives upgrading and rebuilding the container. These files, and the TLS key `plex.key`, are readable by their owner only, and files left open by earlier versions are tightened at start-up. A data directory which the service creates is private too; the permissions of an existing directory are not changed.

> **The service does not run as root**: the container starts as root only to give the data directory to the unprivileged `node` user (uid and gid 1000), then runs Node and ffmpeg as that user. On the host, `./data` therefore belongs to uid 1000, and you may need `sudo` to read or back it up. (With rootless Docker or user namespaces it appears as the corresponding subordinate uid.)
>
> **Upgrading**: if you cloned `wsh258/jellyfin2plex`, first run `git remote set-url origin https://github.com/sam-truscott/jellyfin2plex.git`. Then run `git pull`, then `docker compose up -d --build`. Root-owned data from earlier versions is taken over automatically; no manual `chown` is needed. Use the new `docker-compose.yml` as it is, or keep the `CHOWN`, `SETGID` and `SETUID` capabilities if you drop the others.
>
> - To run as another user, set `user: "<uid>:<gid>"` in `docker-compose.yml`. Nothing is then chowned, so run `sudo chown -R <uid>:<gid> ./data` first; the container stops with a message if it cannot write to the directory or read its files.
> - If you mount your own `TRANSCODE_DIR`, make it writable by uid 1000 (or your `user:`). Only the data directory is taken over.
> - `PLEX_PORT` and `ADMIN_PORT` must be 1024 or higher with host networking.

4. Open the admin panel and **claim the server with your Plex account** (required for PS5):
   - In a browser, go to `http://<host IP>:32401`;
   - Enter the admin token when asked. It is `ADMIN_TOKEN` if you set it; otherwise a random token is generated on first start, printed once in the log and saved to `data/admin-token` (in Docker: `docker compose exec -u node jellyfin2plex cat /data/admin-token`; leave out `-u node` if you set `user:` in `docker-compose.yml`. Without it, `exec` runs as root, which is not allowed to read the file);
   - Click **Claim with Plex login (OAuth PIN)**, then sign in and authorise on the `app.plex.tv` page that opens;
   - Alternatively, get a `claim-xxxx` code from `https://plex.tv/claim` (valid for 4 minutes), then either enter it in the admin panel or set it as `PLEX_CLAIM` in `.env` and restart.

5. Wait about 15–30 seconds, then confirm in the admin panel that all three of these are green / ready:
   - **Claimed** (shows your Plex username)
   - **PubSub online** (shows `Connected`)
   - **plex.direct certificate** (shows `Ready (*.xxxx.plex.direct)`)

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

## Sharing and the Jellyfin user

Everyone who uses this server acts as **one Jellyfin user**: they see that user's libraries and share its watch history. Playback sessions are kept apart: someone you share with can list, stop or replace only their own, while the owner (and a LAN client which needs no token) sees them all. If `plex.tv` cannot say that a device on the access list is the owner's, it is treated like one you share with until it can.

- **Recommended**: create a dedicated non-admin user in Jellyfin, give it access to only the libraries you want to serve, and set `JELLYFIN_USERNAME` (or `JELLYFIN_USER_ID`) to it. A warning is logged at start-up if the chosen user is an administrator.
- **If neither is set**, the first Jellyfin administrator is used, and **only the Plex account that claimed the server is let in**. People you share the server with through Plex are refused. Each of your devices is checked with `plex.tv` the first time and then remembered, so it keeps working when `plex.tv` is unreachable. A remembered device is checked again about once a day, and forgotten only if `plex.tv` answers that its token is invalid or belongs to someone else; an outage, a server error or rate limiting changes nothing.
- **If either is set**, people the Plex server is shared with can use it, as that Jellyfin user. When you stop sharing, their access ends at the next successful fetch of the access list: when Plex reports the change, and otherwise within 30 minutes. If the list cannot be fetched, the stored one stays in force.
- A username or ID which matches no Jellyfin user is an error. Another user is never substituted; the service keeps running and tries again on later requests.

> **Upgrading, if you already share the server**: without `JELLYFIN_USERNAME` or `JELLYFIN_USER_ID`, the people you share with stop having access. Set one of them, preferably to a dedicated non-admin user, and restart. Your own devices need `plex.tv` to be reachable the first time they connect after the upgrade.

`ALLOW_UNAUTHENTICATED_LAN=true`, and the period before the server is claimed, let anyone on the LAN in as the mapped user regardless of the above. Neither lets in an internet address. LAN means loopback or a private IPv4 address. The `100.64.0.0/10` range is not included, as some ISPs put other customers in it, so Tailscale clients need a Plex token.

So that websites cannot use this through a browser on your LAN, a request is let in without a stored token only if both of these hold:

- it has no `Origin` header, or one naming the server itself or `https://app.plex.tv`;
- its `Host` is an IP address, `localhost`, a name without a dot, a `*.plex.direct` name, or a name ending in `.local`, `.lan`, `.home`, `.internal`, `.home.arpa` or `.localhost`.

If you reach an unclaimed server through any other host name (a public domain or a reverse proxy, say), Plex apps are refused: claim it from the admin panel first. Requests carrying a stored token are not affected.

The notification stream an app keeps open (`/:/eventsource/notifications`) is ended within about 20 seconds of its token being revoked, or of the server being claimed if it was opened without one.

---

## Web admin panel

The panel listens on `http://<host IP>:32401` by default. It is served only on `ADMIN_PORT`, never on the Plex port.

**The admin API always requires a token.** Set `ADMIN_TOKEN`, or leave it empty to have a random one generated in `DATA_DIR/admin-token` (readable by its owner only) and reused on later starts. To replace a generated token, delete that file and restart. Scripts send it as `Authorization: Bearer <token>` or `X-Admin-Token: <token>`; `POST` requests must also send `Content-Type: application/json`, and cross-origin requests are refused. Wrong tokens are limited to 10 at once and then one every 6 seconds for each client address; beyond that the address gets `429` whatever it sends. Clients behind one reverse proxy or Docker NAT share that allowance. If you use a reverse proxy, it must pass the original `Host` header through. The panel itself is plain HTTP, so do not expose it to the internet.

**Transcode segment URLs work without a Plex token**, because some native players omit it on segment requests. Instead, each URL carries a random per-session token, and Jellyfin HLS URLs are also signed, so only the exact URLs handed out in a playlist can be fetched (`GET` and `HEAD` only). They stop working after 30 minutes of inactivity, after which playback has to be started again, and as soon as the Plex token they were issued to is revoked (a transcode already running is then left to expire when idle). URLs handed to a LAN client which needed no token stop working once the server is claimed, unless `ALLOW_UNAUTHENTICATED_LAN=true`. A response which is already being sent, such as a direct play download, is not cut off. Treat them as secrets.

**Server paths stay on the server.** The file name reported to Plex clients is a made-up one (`/media/<rating key>.<extension>`), so your directory layout and `.strm` URLs are not part of the metadata. The one deliberate exception is `STRM_MODE=redirect`, which sends the `.strm` URL itself to the client.

**Logs are redacted.** Known token parameters and headers, URL credentials, claim codes and session tokens are replaced with `REDACTED`, and URLs in ffmpeg and ffprobe output are cut down to scheme and host. The one exception is a newly generated admin token, which is logged once so that you can read it. Redaction cannot recognise every secret, so check a log before sharing it.

Claiming through the Plex port (`POST /myplex/claim`) is refused for requests from other websites (any `Origin` other than the server's own or `https://app.plex.tv`; before the first claim, also any `Host` not listed under [Sharing and the Jellyfin user](#sharing-and-the-jellyfin-user)), and once claimed only the owner may call it.

A claimed server cannot be claimed again. To move it to another Plex account, use **Unclaim server** in the panel, then claim it as before. Until it has been claimed again, devices on the LAN can use the server without a Plex token, just as before the first claim.

It covers all day-to-day administration:

- **Plex claim and connection status**: one-click OAuth PIN claim, manual `claim-` claim, unclaiming, republishing the LAN connection, manually requesting or refreshing the `*.plex.direct` certificate, and viewing the PubSub heartbeat and GDM status.
- **Source server and library management**: view the Jellyfin server version and currently bound user, and refresh all Jellyfin library sections with one click.
- **Playback and subtitle settings**: switch the global ASS subtitle mode on the fly (`sidecar` soft subtitles without burn-in / `burn` server-side burn-in), view and clear the `.strm` `ffprobe` probe cache, and check that `ffmpeg` is available.
- **Active session status**: view connected clients and details of the library `sectionId` and type mappings.

---

## Connection limits

So that stalled or hostile clients cannot tie up the service, a connection to the Plex port is closed if:

- it sends nothing for 15 seconds after connecting, or has not finished its TLS handshake and request headers within 30 seconds;
- a request body has not arrived 60 seconds after its headers;
- it is idle for about a minute between requests, or has not sent the headers of its next request about 95 seconds after the previous response.

A response which is being sent is never timed out, so long direct plays and paused players are unaffected. The Plex port accepts 512 connections at once and the admin port 64; further ones are refused. There is no per-address limit, as clients behind Docker NAT or a reverse proxy can share one address, so someone who keeps reconnecting can still fill the Plex port. Do not rely on these limits as protection for a server exposed to the internet.

---

## Turning plex.tv off

With `ENABLE_PLEX_TV=false` this service makes no request to `plex.tv` or Plex PubSub. It does not control what Plex apps send to Plex themselves, and it does not remove what was already registered with your account.

- **Tokens** are checked only against those stored here: the server's own, the owner devices verified earlier and, if `JELLYFIN_USERNAME` or `JELLYFIN_USER_ID` is set, the access list as last synced. New devices are refused. The stored access list no longer changes and owner devices are not checked again, so **someone you have since stopped sharing with, or a device you have since signed out, keeps access** until you unclaim the server or turn `plex.tv` back on.
- **Claiming** (OAuth login, claim code, `PLEX_CLAIM` and `POST /myplex/claim`), republishing and certificate requests are unavailable. The panel disables these buttons and the API answers HTTP 409. **Unclaim server** still works.
- **The stored `*.plex.direct` certificate** is still used, but is not renewed, so it eventually expires.
- **A server which was never claimed** serves the LAN as before.

---

## What is sent to plex.tv

This applies when `ENABLE_PLEX_TV` is `true` (the default). Nothing is sent on a schedule until the server is claimed. As with any connection, Plex also sees your public IP address.

**Every HTTPS API request** carries identifying headers: product (`Plex Media Server`), the emulated server version, the machine identifier, the server name, `Linux` as device and platform, and the CPU architecture. Login requests made by the panel instead send `Jellyfin2Plex` `1.0.0`, a separate random client identifier, the server name followed by `Setup`, `Web`, and the operating system. The PubSub stream sends only the product and machine identifier headers.

| What | Data | When |
| --- | --- | --- |
| Claiming | The claim code, then the new server token to look up the owner's account. With OAuth login, a PIN is created and checked, and your account token is used to fetch a claim code | When you claim. The PIN is checked every 2 seconds for up to 5 minutes |
| Publishing | Server token, machine identifier, LAN addresses and port, server name, version, and each library's number, name, type and UUID | On claiming, at start-up, every 30 minutes, after a new certificate, and on **Republish connection** |
| Access list | Server token and machine identifier, to fetch the tokens allowed to use the server | On claiming, at start-up, every 30 minutes, when PubSub reports a sharing or Plex Home change and, if sharing is enabled, when an unknown token arrives (at most every 15 seconds). Never more than one request at a time |
| Token checks | **The token presented by a client**, sent to `servers.plex.tv` to ask whose it is. This includes invalid tokens sent by anyone who can reach the server | When a claimed server receives a token it has not stored, of at most 4096 characters. A refusal is remembered for 60 seconds (5 if `plex.tv` could not answer). `POST /myplex/claim` asks again for a token which is not a stored owner token. Lookups are limited to 10 at once and then one every 3 seconds for each client address, and 60 at once and then one a second in total; beyond that a token is refused without being remembered, so a later attempt can succeed. Clients behind one proxy or NAT share an address. If sharing is enabled, each token on the access list is also asked about when it is first used after a start and then about once a day (after 5 minutes if there was no answer), to tell the owner's devices from other people's |
| Owner device re-checks | **Each stored owner device token**, sent to `servers.plex.tv` to ask whether it is still the owner's | At start-up and every 30 minutes, for tokens not confirmed in the last 24 hours: one at a time, at most 5 each time, stopping at the first which gets no answer |
| Certificate | Server token, machine identifier and a signing request for `*.<hash>.plex.direct` containing the public key. **The private key never leaves the server** | On claiming, then when the certificate is missing or has under 30 days left (checked at start-up and every 30 minutes, at most one attempt a day), and whenever the panel or Plex asks for one. The result is polled every 3 seconds for up to 90 seconds |
| PubSub connection | Server token, to fetch the list of PubSub hosts; then a connection to one of them with the owner's account number, the machine identifier and the server token | Kept open while claimed; reconnects after between 5 seconds and 5 minutes |

---

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `JELLYFIN_URL` | **Required** | Jellyfin server address, e.g. `http://192.168.1.100:8096` |
| `JELLYFIN_API_KEY` | **Required** | API key created in the Jellyfin dashboard |
| `JELLYFIN_USER_ID` | First administrator, owner only | UUID of the Jellyfin user to map (playback history syncs to this user). See [Sharing and the Jellyfin user](#sharing-and-the-jellyfin-user) |
| `JELLYFIN_USERNAME` | First administrator, owner only | Username of the Jellyfin user to map (used when `JELLYFIN_USER_ID` is not set). Required, or `JELLYFIN_USER_ID`, to share the server |
| `PLEX_SERVER_NAME` | `Jellyfin2Plex` | Server name shown in Plex clients |
| `PLEX_PORT` | `32400` | Plex protocol port (serves both HTTP and HTTPS) |
| `ADMIN_PORT` | `32401` | Standalone admin panel HTTP port; set to `0` to disable the panel |
| `ADVERTISE_IP` | Auto-detected | LAN IP reported to `plex.tv` (recommended for multiple network interfaces, Docker bridge mode or cross-subnet setups; comma-separated for several) |
| `ADVERTISE_PORT` | Same as `PLEX_PORT` | Port reported to `plex.tv` |
| `PLEX_CLAIM` | Empty | `claim-xxxx` code for automatic claiming on first start (valid for 4 minutes; you can instead claim via OAuth login in the admin panel after startup) |
| `DATA_DIR` | `./data` | Persistent data directory (always mounted at `/data` in Docker deployments) |
| `TRANSCODE_DIR` | `jellyfin2plex-transcode` in the system temp directory | Temporary directory for FFmpeg segments and remux cache (cleaned up automatically when playback ends or on idle timeout) |
| `MAX_TRANSCODES` | `8` | How many local FFmpeg sessions (used for `.strm` files) may exist at once. Each user may have at most half, rounded up (the owner's devices count as one user, as do all LAN clients without a token): beyond that their least recently used one is stopped. When others have filled the rest, playback is refused with `503` |
| `STRM_MODE` | `jellyfin` | Connection mode for `.strm` remote files: `jellyfin` / `proxy` / `redirect`. `redirect` reveals the URL, credentials included, to every client that can play the item. Where this service follows a `.strm` URL itself, only HTTP(S) redirects are accepted (at most 5), and a redirect to another origin is sent only the `User-Agent`, `Referer`, `Accept` and `Accept-Language` of the item's required headers |
| `ASS_SUBTITLE_MODE` | `sidecar` | ASS/SSA subtitle handling: `sidecar` (convert to external SRT without burn-in, recommended) / `burn` (server-side burn-in) |
| `ENABLE_PLEX_TV` | `true` | Allow this service to contact `plex.tv` and Plex PubSub. See [Turning plex.tv off](#turning-plextv-off) |
| `ENABLE_GDM` | `true` | Enable GDM LAN broadcast auto-discovery on UDP `32414` |
| `ALLOW_UNAUTHENTICATED_LAN` | `false` | Allow access from the LAN without a Plex token (recommended for local debugging only; keep `false` for PS5 use) |
| `ADMIN_TOKEN` | Empty | Admin panel token (if empty, a random one is generated and saved to `DATA_DIR/admin-token`) |
| `LOG_LEVEL` | `info` | Log level: `debug` / `info` / `warn` / `error` |

---

## Project layout and local development

```text
src/
├── admin/          # Embedded web admin panel and status/action API
├── jellyfin/       # Jellyfin API wrapper, library sync and mixed-library splitting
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
