# Jellyfin2Plex

将你现有的 **Jellyfin** 媒体库暴露为兼容 **Plex Media Server (PMS)** 协议的反向代理兼容层，让 **PS5 官方 Plex App** 及其他 Plex 客户端（Apple TV、Infuse、Plex Web、iOS、Android 等）直接访问和播放 Jellyfin 媒体库。

架构与协议实现参考了开源项目 [braedonsaunders/ether](https://github.com/braedonsaunders/ether) 的 Plex 前端适配层和 `plex.tv` 注册机制：

- **单端口 HTTP + HTTPS 双协议**（端口 `32400`）：通过 TLS ClientHello 字节嗅探，同时响应明文 `http://` 和加密 `https://*.plex.direct`。
- **完整 `plex.tv` 接入**：支持 OAuth PIN 一键认领与 `PLEX_CLAIM` 自动认领、自动申请并热重载 `*.plex.direct` 正式 TLS 证书、维持 PubSub SSE 在线心跳（PS5 App 中显示在线）、发布局域网连接地址。
- **GDM 局域网自动发现**：UDP `32414` 组播响应。
- **Jellyfin 混合库自动拆分**：若你的 Jellyfin 库为混合内容（未指定 `CollectionType`，同时含电影与剧集），自动拆分为独立的 Plex 电影库和剧集库。
- **STRM 远程直链兼容**：为 `.strm` 远程文件自动估算媒体大小，支持 `jellyfin`（默认代理）、`proxy`（直读直链转发）、`redirect`（302 重定向）三种模式。
- **PS5 友好播放与字幕引擎**：
  - `MP4 + H.264/HEVC + AAC/AC3/EAC3` 优先 **Direct Play**（零转码、透传 `Range`/`206`）。
  - **纯 TypeScript ISO-BMFF (fMP4) 分轨 DASH 引擎**：基于 Jellyfin 硬件转码 HLS fMP4 分片实时拆分音视频轨道，生成带 RLE `<SegmentTimeline>` 的 `start.mpd`，规避 Jellyfin 渐进流 Seek 异常并实现秒级拖动；同时支持外置/内封 **ASS/SSA 字幕服务端硬烧录**（使用 Jellyfin CJK 字体）。
  - **外挂 SRT/VTT 净化**：自动剥离 `{\...}` ASS 特效标签，提升客户端软解字幕可读性；Infuse 等支持直解 ASS 的客户端保留 Direct Play。
  - 所有转发的播放列表 URL 均会剥离 `api_key`，**不会将 Jellyfin API 密钥泄露给客户端**。
- **自带中文管理面板**（端口 `32401`，也挂载在 `32400/jellyfin2plex`）：实时查看认领、证书、PubSub、媒体库映射和播放会话状态。

---

## 快速部署（Docker Compose）

1. 复制并编辑环境变量文件，填入你的 Jellyfin 地址与 API 密钥：

```bash
cp .env.example .env
```

2. 启动容器：

```bash
docker compose up -d --build
```

> **网络模式说明**：
> - **Linux 宿主机**：默认 `network_mode: host` 最佳，可自动获取宿主机真实局域网 IP 并支持 GDM 组播发现。
> - **Windows / macOS Docker Desktop 或 Bridge 模式**：编辑 `docker-compose.yml` 注释 `network_mode: host` 并打开 `ports` 映射，同时在 `.env` 中设置 `ADVERTISE_IP=你的宿主机局域网IP`（例如 `192.168.1.100`）。

3. 打开管理面板完成 **Plex 账号认领**：
   - 访问 `http://<宿主机IP>:32401`
   - 点击 **「通过 Plex 账号一键登录认领 (OAuth PIN)」**，在弹出的 `app.plex.tv` 页面登录并确认授权；
   - 或访问 `https://plex.tv/claim` 获取 `claim-xxxx` 认领码，填入管理面板或 `.env` 的 `PLEX_CLAIM` 后重启。

4. 等待约 15～30 秒，在管理面板确认以下三项为绿色/已就绪：
   - **已认领**（显示你的 Plex 用户名）
   - **PubSub 在线**（`已连接`）
   - **plex.direct 证书**（`已就绪 (*.xxxx.plex.direct)`）

---

## PS5 连接指南

1. 在 PS5 上打开官方 **Plex App** 并登录**同一个 Plex 账号**。
2. 在左侧菜单（或 `More` / 更多）中找到你设置的服务器名称（默认 `Jellyfin2Plex`），进入即可浏览并置顶媒体库。
3. **如果 PS5 显示服务器“不可达”或“间接连接 (Indirect)”**：
   - 通常是路由器开启了 **DNS Rebinding Protection（DNS 重绑定保护）**，导致 PS5 无法解析 `*.plex.direct` 到局域网 IP。
   - **解决方法**：在路由器 DNS 设置中为域名 `plex.direct` 添加白名单例外（如 OpenWrt / AdGuard Home / dnsmasq 配置 `rebind-domain-ok=/plex.direct/`），或在 PS5 网络设置中将 DNS 临时改为 `223.5.5.5` / `1.1.1.1` / `8.8.8.8`。
   - **OpenWrt / iStoreOS / PassWall2 特别提示**：若软路由安装了 PassWall2 等会接管 `53` 端口独立 dnsmasq 实例的插件，仅修改 UCI `dhcp.@dnsmasq[0]` 可能不生效，需同时在 `/etc/dnsmasq.conf` 中追加 `rebind-domain-ok=/plex.direct/`（及可选的本地域名解析 `address=/你的plex.direct域名/宿主机局域网IP`）并重启 PassWall2 / dnsmasq。若 PS5 使用主路由 DNS，还需在主路由同样放行 `plex.direct`。
4. **确认 PS5 与本容器处于同一局域网网段**，且宿主机防火墙放行 TCP `32400`（以及可选 UDP `32414`）。

---

## 环境变量说明

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JELLYFIN_URL` | 必填 | Jellyfin 服务地址，如 `http://192.168.1.100:8096` |
| `JELLYFIN_API_KEY` | 必填 | Jellyfin 控制台创建的 API 密钥 |
| `JELLYFIN_USER_ID` / `JELLYFIN_USERNAME` | 自动选第一个管理员 | 指定要映射的 Jellyfin 用户（观看进度会同步到该用户） |
| `PLEX_SERVER_NAME` | `Jellyfin2Plex` | 在 Plex 客户端中显示的服务器名称 |
| `PLEX_PORT` | `32400` | Plex 协议服务端口（同时支持 HTTP/HTTPS） |
| `ADMIN_PORT` | `32401` | 管理面板端口（设 `0` 可关闭独立端口） |
| `ADVERTISE_IP` | 自动探测 | 上报给 `plex.tv` 的局域网 IP（多网卡或 Bridge 模式建议填写） |
| `ADVERTISE_PORT` | 同 `PLEX_PORT` | 上报给 `plex.tv` 的端口 |
| `PLEX_CLAIM` | 空 | 首次启动自动认领用的 `claim-xxxx`（4 分钟有效） |
| `STRM_MODE` | `jellyfin` | `.strm` 远程文件播放方式：`jellyfin` / `proxy` / `redirect`（未探测 `.strm` 自动本地 `ffprobe` 与直链转封装） |
| `ASS_SUBTITLE_MODE` | `sidecar` | ASS 字幕处理方式：`sidecar`（免烧录转外挂 SRT，推荐）/ `burn`（服务端烧录） |
| `ENABLE_PLEX_TV` | `true` | 是否启用 `plex.tv` 注册、PubSub 在线状态和证书申请 |
| `ENABLE_GDM` | `true` | 是否启用 UDP `32414` 局域网发现 |
| `ALLOW_UNAUTHENTICATED_LAN` | `false` | 是否允许局域网免 Token 访问（仅调试用） |
| `ENABLE_BILIBILI` | `false` | 是否启用哔哩哔哩（Web 正常版）虚拟媒体库（亦可在管理面板扫码登录后启用） |
| `BILIBILI_SECTION_NAME` | `哔哩哔哩` | 哔哩哔哩虚拟媒体库在 Plex 中的显示名称 |
| `ENABLE_LIVE` | `false` | 是否启用聚合直播（斗鱼 / 虎牙 / 抖音）虚拟媒体库 |
| `LIVE_SECTION_NAME` | `聚合直播` | 聚合直播虚拟媒体库在 Plex 中的显示名称 |
| `ADMIN_TOKEN` | 空 | 可选管理面板访问密码 |
| `LOG_LEVEL` | `info` | 日志级别：`debug` / `info` / `warn` / `error` |

---

## 本地开发与测试

```bash
npm install
npm run build
npm test
```

启动开发服务器：

```bash
npm start
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
