# Jellyfin2Plex

将你现有的 **Jellyfin** 媒体库暴露为兼容 **Plex Media Server (PMS)** 协议的反向代理兼容层，让 **PS5 官方 Plex App** 及其他 Plex 客户端（Android、iOS、Apple TV、Infuse、Plex Web 等）无缝访问与播放；同时内置 **哔哩哔哩（Web 版）** 与 **聚合直播（斗鱼 / 虎牙 / 抖音）** 虚拟媒体库，开箱即用。

项目基于 **Node.js 22 + TypeScript** 编写，**零运行时第三方 npm 依赖**，镜像精简、内存占用低，非常适合部署在 **OpenWrt / 软路由 / NAS / Linux Docker** 上。

> 协议设计与流媒体实现参考并致谢以下开源项目：
> - [braedonsaunders/ether](https://github.com/braedonsaunders/ether)（Plex 前端协议细节、`plex.direct` 注册及字幕/播放决策机制）
> - [CKopoer/BiliSail](https://github.com/CKopoer/BiliSail)（B 站 Web API 与 DASH/字幕/封面适配思路）
> - [xiaoyaocz/dart_simple_live](https://github.com/xiaoyaocz/dart_simple_live)（斗鱼 / 虎牙 / 抖音直播流与弹幕房间解析方案）

---

## 目录

- [核心功能一览](#核心功能一览)
- [多端播放、STRM 与字幕策略](#多端播放strm-与字幕策略)
- [快速部署（Docker Compose）](#快速部署docker-compose)
- [PS5 连接与 DNS 排错指南](#ps5-连接与-dns-排错指南)
- [哔哩哔哩与聚合直播使用指南](#哔哩哔哩与聚合直播使用指南)
- [中文 Web 管理面板](#中文-web-管理面板)
- [环境变量参考](#环境变量参考)
- [目录结构与本地开发](#目录结构与本地开发)
- [开源协议](#开源协议)

---

## 核心功能一览

### 1. 完整 Plex 协议与 `plex.tv` 兼容
- **单端口 HTTP + HTTPS 双协议嗅探（端口 `32400`）**：通过 TLS ClientHello 字节嗅探，同一端口同时响应明文 `http://` 与加密 `https://*.plex.direct`。
- **完整 `plex.tv` 注册链路**：
  - 支持管理面板 **OAuth PIN 一键登录认领**，以及通过环境变量 `PLEX_CLAIM` 首次启动自动认领；
  - 自动申请并热重载 `*.plex.direct` 官方签发 TLS 证书；
  - 维持 PubSub SSE 长连接心跳（让 PS5 / 官方客户端持久显示服务器在线），自动发布局域网访问地址。
- **GDM 局域网自动发现**：监听并响应 UDP `32414` 广播，免去手动配置。
- **媒体库智能映射与安全隔离**：
  - Jellyfin **混合内容库**（未指定 `CollectionType`、同时包含电影与剧集）自动拆分为独立的 Plex **电影库**与**剧集库**；
  - 支持全局搜索（同时聚合 Jellyfin、哔哩哔哩与直播间搜索结果）；
  - **播放进度、继续观看（On Deck / Continue Watching）、已看标记（Scrobble）双向同步**到指定 Jellyfin 用户；
  - 所有代理转发的播放列表与分片 URL 均自动剥离 `api_key`，**绝不将 Jellyfin API 密钥泄露给客户端**。

### 2. PS5 / Android / Web 播放与 `.strm` 远程直链引擎
- **Direct Play 优先**：兼容容器与编码（如 `MP4 + H.264/HEVC + AAC/AC3/EAC3`）零转码直连播放，透传 `Range` / `206 Partial Content`。
- **纯 TypeScript ISO-BMFF（fMP4）分轨 DASH 引擎**：实时解析并拆分 Jellyfin 转码或 FFmpeg 输出的音视频轨道，生成带 RLE 压缩 `<SegmentTimeline>` 的 `start.mpd`，规避渐进流拖动卡死问题，实现 PS5 秒级 Seek。
- **`.strm` 远程直链深度优化**：
  - 针对未包含完整媒体流信息的 `.strm` 文件，首次访问自动触发本地轻量 `ffprobe` 探测真实编码、分辨率、色深、音轨/字幕轨与时长，并将结果持久化缓存至 `/data/strm-probe.json`（支持估算虚拟文件大小，提升客户端兼容性）；
  - 支持三种 `STRM_MODE`：`jellyfin`（默认）、`proxy`（本服务直连转发并自动随 302 刷新链接）、`redirect`（直连客户端返回 302 重定向）；
  - **绕过 Jellyfin 4K HDR 重度转码（`-c:v copy`）**：远程 `.strm` 媒体遇到音频/容器不兼容时，直接由本地轻量 FFmpeg 零重编码封装（Android 下输出完整 **VOD HLS** 播放列表 `#EXT-X-PLAYLIST-TYPE:VOD` + `#EXT-X-ENDLIST`；PS5 下输出分轨 **DASH**），自动为 HEVC 补充 `hvc1` tag、生成精准 profile/level 声明（如 4K 10-bit `hvc1.2.4.L153.B0` / 1080p 10-bit `hvc1.2.4.L120.B0`）、在 Seek 重启时注入 `-output_ts_offset` 对齐时间戳，且不对远程 `.strm` 触发服务端 PGS 图像字幕硬烧录或码率降级。
  - **老旧容器与编码兼容**：完整映射 `rm`/`rmvb`、`flv`、`asf`/`wmv`、`mpeg`、`ogg` 容器，并自动拦截 `rv40`/`rv30`/`cook` 等客户端不支持的编码走转码兼容路径。

### 3. 多端字幕兼容引擎
- **PS5 / HTML TV / Plex Web 通用字幕端点适配（`/video/:/transcode/universal/subtitles` & `/subtitles/:/transcode/universal/start`）**：
  - 按查询参数 `format` → 请求或会话保存的 `X-Plex-Client-Profile-Extra`（`type=subtitleProfile`）→ 客户端默认策略（Plex Web 默认 `ASS`，PS5 及其他 HTML TV 默认 `SRT`）自动协商输出格式；
  - 返回 Plex 规范 MIME 类型（`application/x-subrip; charset=utf-8`、`text/x-ssa; charset=utf-8`、`text/vtt; charset=utf-8`）及 `Cache-Control: no-store`；
  - 返回 WebVTT 时自动清除 Jellyfin `Stream.vtt` 附带的非标准 `Region:` 头行及时间轴 `region:`/`line:XX%` 属性，确保严格 VTT 解析器正常渲染。
- **Android / Infuse 原生客户端零延迟内嵌字幕**：
  - 对原生客户端隐藏内嵌文本字幕的外部拉取 `key`，使其直接从容器内解轨，避免触发 Jellyfin 动辄数十秒的全文件字幕抽取超时；
  - 当视频同时存在外挂字幕与内嵌字幕时，自动扣减前序外挂轨道数量以修正内嵌字幕 `containerIndex`。
- **ASS / SSA 特效字幕双模式（`ASS_SUBTITLE_MODE`）**：
  - `sidecar`（默认推荐）：免转码将 ASS/SSA 转为外挂 SRT/VTT 软字幕，自动剥离 `{\...}` 特效标签并将 `\N`/`\n` 转为换行、`\h` 转为空格，大幅降低软路由 CPU 负载并避免高码率 HEVC 硬烧录报错；
  - `burn`：服务端硬烧录 ASS，保留复杂字体排版与定位特效（支持 Jellyfin CJK 字体，需宿主机具备一定编码性能）。

### 4. 哔哩哔哩（Web 正常版，非 TV 大会员）
- **独立虚拟媒体库**：开启并登录后，在 Plex 客户端中出现「哔哩哔哩」媒体库（名称可自定义），支持 **PS5 与移动端原生扫码登录**（无需电视大会员）或备用网页 Cookie 导入。
- **完整 Web 接口能力**：
  - 内置 **WBI 请求签名**与画质偏好设置（`4K / 1080P60 / 1080P 高码率 / 1080P 标准 / 720P`）；
  - 自动优先挑选兼容性最佳的 H.264 / HEVC 流（避开 PS5/Web 不易直解的 AV1）通过 DASH `SegmentBase` 代理直推，音视频直连免转码；
  - **丰富的二级分类与个人片单**：支持「刷新首页推荐（换一换）」「刷新关注动态」「首页推荐」「关注动态」「综合热门」「我的收藏夹」「稍后再看」「观看历史」以及 **动画 / 音乐 / 游戏 / 知识 / 科技 / 生活 / 影视** 七大分区；
  - 支持 **多 P 分集浏览与选集**、**全局搜索**，并将 **B 站自带字幕 / AI 字幕** 实时转换为 Plex 可识别的 `SRT / VTT / ASS` 软字幕轨道；
  - **横屏封面防裁剪适配**：对 16:9 横屏视频封面按宽度等比缩放补全为标准纵向海报尺寸（`/thumb/fit2`），避免在 Plex 海报墙中被截断左右文字。

### 5. 聚合直播（斗鱼 / 虎牙 / 抖音，SimpleLive 风格）
- **零重编码轻量转封装**：内置**斗鱼、虎牙**（Tars 编码 + `antiCode` 签名解析）、**抖音**（`a_bogus` 签名 + 默认/自定义 `ttwid` Cookie）三大平台直播流解析，由本地 FFmpeg 零重编码（`-c copy`）同步适配 **PS5（fMP4 DASH）** 与 **Android/移动端（HLS）**，停止播放自动清理子进程，极低内存与 CPU 占用。
- **大厅导航与个人关注**：内置「我的关注（仅看正在直播）」、三大平台热门及热门游戏分类（英雄联盟 / 炉石传说 / 王者荣耀 / 主机游戏 / 游戏直播），同样接入全局搜索，并可在管理面板搜索主播或粘贴房间号/链接一键关注。

---

## 多端播放、STRM 与字幕策略

| 场景 | PS5 / HTML TV | Plex Web | Android / iOS / Infuse |
| --- | --- | --- | --- |
| **本地兼容 MP4 (`H.264/HEVC + AAC`)** | Direct Play 直连 | 视编码走 Direct Play 或 DASH | Direct Play 直连 |
| **本地 MKV / 非兼容音视频** | Jellyfin 硬件转码 → 分轨 DASH（支持秒级拖动） | Jellyfin 转码 → DASH / HLS | Direct Play 或本地兼容转码 |
| **`.strm` 远程直链（含 4K HDR）** | 本地 FFmpeg `-c:v copy` 分轨 DASH（自动补 `hvc1`；不烧录 PGS） | 本地轻量转封装 DASH / HLS | 本地 FFmpeg `-c:v copy` 完整 VOD HLS（支持随时 Seek） |
| **内嵌 SRT / TEXT 字幕** | 通过 `/transcode/universal/subtitles` 默认返回 SRT（或按 `profileExtra` 返回） | 默认返回 ASS（支持 libjass 渲染） | 容器内解轨 Direct Play（免全文件抽取耗时） |
| **ASS / SSA 特效字幕** | 默认 `sidecar` 转净化 SRT（可选 `burn` 烧录） | 软字幕 `ASS` 或服务端烧录 | 原生客户端保留 ASS 直解渲染 |
| **PGS / VOBSUB 图像字幕** | 本地文件触发服务端硬烧录；远程 `.strm` 自动跳过防崩 | 服务端硬烧录 | 原生客户端直解 |
| **B 站视频 & AI 字幕** | DASH `SegmentBase` 直推 + 软字幕 | DASH 直推 + 软字幕 | DASH / MP4 + 软字幕 |
| **斗鱼 / 虎牙 / 抖音直播** | 本地 FFmpeg 轻量转封装 DASH | DASH / HLS | 本地 FFmpeg 轻量转封装 HLS |

---

## 快速部署（Docker Compose）

1. 克隆仓库并复制环境变量模板：

```bash
git clone https://github.com/wsh258/jellyfin2plex.git
cd jellyfin2plex
cp .env.example .env
```

2. 编辑 `.env`，填入必填项 `JELLYFIN_URL`（如 `http://192.168.1.100:8096`）与 `JELLYFIN_API_KEY`（在 Jellyfin 控制台 → API 密钥生成）。

3. 构建并后台启动容器：

```bash
docker compose up -d --build
```

> **网络模式说明**：
> - **Linux / 软路由 / NAS（推荐）**：`docker-compose.yml` 默认启用 `network_mode: host`，可自动探测宿主机局域网 IP、支持 UDP `32414` GDM 局域网发现，同时省去端口转发开销。
> - **Windows / macOS Docker Desktop 或 Bridge 模式**：编辑 `docker-compose.yml`，注释 `network_mode: host` 并取消 `ports`（`32400/tcp`、`32401/tcp`、`32414/udp`）注释，同时在 `.env` 中显式填写 `ADVERTISE_IP=你的宿主机局域网IP`（如 `192.168.1.100`）。

> **持久化数据卷（`/data`）**：`docker-compose.yml` 已默认挂载 `./data:/data`，内部保存认领状态（`state.json`）、评分键映射（`idmap.json`）、B 站登录凭证（`bilibili.json`）、直播关注列表（`live.json`）及 `.strm` 探测缓存（`strm-probe.json`），升级重建容器不会丢失配置。

4. 打开管理面板完成 **Plex 账号认领**（PS5 必须完成）：
   - 浏览器访问 `http://<宿主机IP>:32401`（或 `http://<宿主机IP>:32400/jellyfin2plex`）；
   - 点击 **「通过 Plex 账号一键登录认领 (OAuth PIN)」**，在弹出的 `app.plex.tv` 页面登录并授权；
   - 或前往 `https://plex.tv/claim` 获取 `claim-xxxx` 认领码（4 分钟有效），填入管理面板手动认领或写入 `.env` 的 `PLEX_CLAIM` 后重启。

5. 等待约 15～30 秒，在管理面板确认以下三项均显示为绿色 / 已就绪：
   - **已认领**（显示你的 Plex 用户名）
   - **PubSub 在线**（`已连接`）
   - **plex.direct 证书**（`已就绪 (*.xxxx.plex.direct)`）

---

## PS5 连接与 DNS 排错指南

1. 在 PS5 上打开官方 **Plex App** 并登录**同一个 Plex 账号**。
2. 在左侧导航栏（或 `More / 更多`）中找到你的服务器名称（默认 `Jellyfin2Plex`），进入即可浏览、置顶电影/剧集库，以及启用后的「哔哩哔哩」「聚合直播」。
3. **如果 PS5 显示服务器“不可达”或“间接连接 (Indirect)”**：
   - 绝大多数情况是路由器开启了 **DNS Rebinding Protection（DNS 重绑定保护）**，屏蔽了将 `*.plex.direct` 解析到私网 IP（`192.168.x.x` / `10.x.x.x`）。
   - **解决方法**：在路由器 DNS 设置中为 `plex.direct` 添加白名单例外（OpenWrt / AdGuard Home / dnsmasq 配置 `rebind-domain-ok=/plex.direct/`），或在 PS5 网络设置中将 DNS 临时设为 `223.5.5.5` / `1.1.1.1` / `8.8.8.8`。
   - **OpenWrt / iStoreOS / PassWall2 特别提示**：若软路由安装了 PassWall2 等会接管 `53` 端口独立 `dnsmasq` 实例的插件，仅修改 UCI `dhcp.@dnsmasq[0]` 可能不生效，需在 `/etc/dnsmasq.conf` 中追加 `rebind-domain-ok=/plex.direct/`（以及可选的 `address=/你的plex.direct域名/宿主机局域网IP`）并重启 PassWall2 / `dnsmasq`。若 PS5 默认网关/DNS 指向主路由，请确保**主路由 DNS** 同样放行 `plex.direct`。
4. 确认 PS5 与容器处于同一局域网网段，且宿主机防火墙放行 TCP `32400`（以及可选 UDP `32414`）。

---

## 哔哩哔哩与聚合直播使用指南

无需修改 `.env` 也能直接通过管理面板开启（亦支持用 `.env` 预置开关）：

- **启用哔哩哔哩**：
  1. 进入管理面板「哔哩哔哩」卡片，点击 **「扫码登录 B 站」** 并使用手机 B 站 App 扫码确认（亦支持粘贴网页 Cookie），登录后自动启用「哔哩哔哩」媒体库并同步给 `plex.tv`；
  2. 可在面板下拉框选择默认画质偏好（最高 4K / 1080P60 等）并保存；
  3. PS5 如未立即看到新分区，可在左侧菜单下拉刷新或点击面板右上角「刷新媒体库」。
- **启用聚合直播**：
  1. 在管理面板「聚合直播」卡片点击 **「启用直播库」**；
  2. 直接按平台搜索主播关键字并点击关注，或粘贴斗鱼/虎牙/抖音房间号或直播间链接添加关注；抖音如遇风控可在面板填入自定义抖音 Cookie（留空则使用默认游客 `ttwid`）；
  3. 添加或开关完成后自动发布更新到客户端，进入「聚合直播」即可看到「我的关注（正在直播）」与各平台热门分区。

---

## 中文 Web 管理面板

默认监听在 `http://<宿主机IP>:32401`（同时挂载在 `http://<宿主机IP>:32400/jellyfin2plex`；设置 `ADMIN_TOKEN` 后操作接口需输入管理密码）。面板集成全部日常运维能力：

- **Plex 认领与连接状态**：OAuth PIN 一键认领、手动 `claim-` 认领、重新发布局域网连接、手动申请/刷新 `*.plex.direct` 证书、查看 PubSub 心跳与 GDM 状态。
- **源站与媒体库管理**：查看 Jellyfin 服务器版本与当前绑定用户、一键刷新 Jellyfin + B 站 + 直播所有媒体库分区列表。
- **播放与字幕设置**：在线切换全局 ASS 字幕模式（`sidecar` 免烧录软字幕 / `burn` 服务端硬烧录）、查看并一键清空 `.strm` `ffprobe` 探测缓存、检查 `ffmpeg` 可用性。
- **B 站与聚合直播管理**：扫码登录 / Cookie 管理 / 退出登录、切换默认画质、跨平台搜索直播间、增删关注主播与查看实时开播状态。
- **活跃会话状态**：查看客户端接入情况、媒体库 `sectionId` 与类型映射明细。

---

## 环境变量参考

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JELLYFIN_URL` | **必填** | Jellyfin 服务地址，例如 `http://192.168.1.100:8096` |
| `JELLYFIN_API_KEY` | **必填** | Jellyfin 控制台创建的 API 密钥 |
| `JELLYFIN_USER_ID` | 自动选首个管理员 | 指定要映射的 Jellyfin 用户 UUID（播放记录将同步至此用户） |
| `JELLYFIN_USERNAME` | 自动选首个管理员 | 指定要映射的 Jellyfin 用户名（未设 `JELLYFIN_USER_ID` 时生效） |
| `PLEX_SERVER_NAME` | `Jellyfin2Plex` | 在 Plex 客户端内显示的服务器名称 |
| `PLEX_PORT` | `32400` | Plex 协议端口（单端口同时监听 HTTP 与 HTTPS） |
| `ADMIN_PORT` | `32401` | 独立管理面板 HTTP 端口；设为 `0` 可关闭独立端口（仅通过 `:32400/jellyfin2plex` 访问） |
| `ADVERTISE_IP` | 自动探测 | 上报给 `plex.tv` 的局域网 IP（多网卡、Docker Bridge 模式或跨网段部署建议填写，支持逗号分隔多个） |
| `ADVERTISE_PORT` | 同 `PLEX_PORT` | 上报给 `plex.tv` 的端口 |
| `PLEX_CLAIM` | 空 | 首次启动自动认领用的 `claim-xxxx`（4 分钟有效；亦可启动后通过管理面板 OAuth 登录认领） |
| `DATA_DIR` | `./data` | 持久化数据目录（Docker 部署固定挂载为 `/data`） |
| `TRANSCODE_DIR` | 系统临时目录下 `jellyfin2plex-transcode` | FFmpeg 临时分段与转封装缓存目录（退出播放或空闲超时自动清理） |
| `STRM_MODE` | `jellyfin` | `.strm` 远程文件直连模式：`jellyfin` / `proxy` / `redirect` |
| `ASS_SUBTITLE_MODE` | `sidecar` | ASS/SSA 字幕处理模式：`sidecar`（免烧录转外挂 SRT，推荐）/ `burn`（服务端硬烧录） |
| `ENABLE_PLEX_TV` | `true` | 是否启用 `plex.tv` 注册、PubSub 在线状态维持与 `plex.direct` 证书申请 |
| `ENABLE_GDM` | `true` | 是否启用 UDP `32414` GDM 局域网广播自动发现 |
| `ALLOW_UNAUTHENTICATED_LAN` | `false` | 是否允许局域网内免 Plex Token 访问（仅建议本地调试使用，PS5 场景请保持 `false`） |
| `ENABLE_BILIBILI` | `false` | 是否启用哔哩哔哩虚拟媒体库（亦可在管理面板扫码登录后自动启用） |
| `BILIBILI_SECTION_NAME` | `哔哩哔哩` | 哔哩哔哩虚拟媒体库在 Plex 中的显示名称 |
| `ENABLE_LIVE` | `false` | 是否启用聚合直播虚拟媒体库（亦可在管理面板直接开启） |
| `LIVE_SECTION_NAME` | `聚合直播` | 聚合直播虚拟媒体库在 Plex 中的显示名称 |
| `ADMIN_TOKEN` | 空 | 可选管理面板访问密码（留空则局域网不验证管理密码） |
| `LOG_LEVEL` | `info` | 日志输出级别：`debug` / `info` / `warn` / `error` |

---

## 目录结构与本地开发

```text
src/
├── admin/          # 内嵌中文 Web 管理面板与状态/操作 API
├── bilibili/       # B 站 Web 客户端、WBI 签名、二维码、DASH、AI 字幕与宽度自适应海报
├── jellyfin/       # Jellyfin API 封装、库同步与混合库自动拆分
├── live/           # 斗鱼 / 虎牙 / 抖音解析与轻量 FFmpeg 转封装管理器
├── net/            # 单端口 HTTP/HTTPS 双协议服务器
├── plex/
│   ├── playback/   # 播放决策引擎、ISO-BMFF 分轨 DASH、VOD HLS、STRM ffprobe 探测
│   └── routes/     # Plex 路由（库、元数据、Hubs/搜索、PlayQueue、进度同步、播放与字幕）
├── plextv/         # plex.tv 账号认领、CSR/TLS 证书申请、PubSub 心跳、GDM 局域网发现
├── config.ts       # 环境变量与 .env 加载解析
└── store.ts        # /data 持久化存储（状态、ID 映射、选轨记忆、虚拟库）
tests/              # Node 内置 test runner 单元测试套件
```

### 本地开发与测试

需要 **Node.js >= 22.0.0**（本地验证需系统安装 `ffmpeg` / `ffprobe` 用于部分媒体工具测试）：

```bash
npm install
npm run build
npm test
```

启动开发或生产服务：

```bash
npm run dev   # Node 22 原生 TypeScript 运行
npm start     # 运行编译产物 dist/src/index.js
```

每次推送至 `main` 分支及 Pull Request 会自动触发 GitHub Actions CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）执行 `npm test`。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
