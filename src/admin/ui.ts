import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { createLogger } from '../logger.js';
import { answerFailure, BadRequestError, parseRequestUrl } from '../net/requestTarget.js';
import { isLivePlatform } from '../live/ids.js';
import type { LivePlatform } from '../live/types.js';
import { isFfmpegAvailable } from '../plex/playback/dashManager.js';
import { clearStrmProbeCache, getStrmProbeCacheCount } from '../plex/playback/strmProbe.js';
import type { PlexDeps } from '../plex/types.js';
import type { GdmResponder } from '../plextv/gdm.js';

const log = createLogger('admin');

export interface AdminContext {
  deps: PlexDeps;
  gdm?: GdmResponder;
  hasRealCert: () => boolean;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'no-cache');
  res.end(buf);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 64 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function checkAdminAuth(req: IncomingMessage, url: URL, adminToken?: string): boolean {
  if (!adminToken) return true;
  const auth = req.headers.authorization ?? '';
  if (auth.startsWith('Bearer ') && auth.slice(7).trim() === adminToken) return true;
  if (req.headers['x-admin-token'] === adminToken) return true;
  if (url.searchParams.get('token') === adminToken) return true;
  return false;
}

function buildHtml(basePath: string, requireToken: boolean): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Jellyfin2Plex 管理面板</title>
<style>
  :root {
    --bg: #0f1117;
    --card: #1a1d27;
    --border: #2a2f3d;
    --text: #eef1f6;
    --muted: #9aa3b2;
    --accent: #e5a00d;
    --accent-hover: #f5b426;
    --ok: #34d399;
    --warn: #fbbf24;
    --err: #f87171;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.5;
  }
  .wrap { max-width: 920px; margin: 0 auto; }
  header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; flex-wrap: wrap; gap: 12px; }
  h1 { margin: 0; font-size: 22px; display: flex; align-items: center; gap: 10px; }
  .badge { font-size: 12px; padding: 3px 8px; border-radius: 999px; background: #262b38; color: var(--muted); font-weight: 500; }
  .badge.ok { background: rgba(52,211,153,.15); color: var(--ok); }
  .badge.warn { background: rgba(251,191,36,.15); color: var(--warn); }
  .badge.err { background: rgba(248,113,113,.15); color: var(--err); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; margin-bottom: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
  .card h2 { margin: 0 0 12px; font-size: 15px; color: var(--text); }
  .kv { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,.04); font-size: 13px; }
  .kv:last-child { border-bottom: 0; }
  .kv .k { color: var(--muted); white-space: nowrap; }
  .kv .v { text-align: right; word-break: break-all; }
  button {
    background: var(--accent); color: #111; border: 0; border-radius: 8px;
    padding: 9px 14px; font-size: 13px; font-weight: 600; cursor: pointer;
    transition: background .15s;
  }
  button:hover { background: var(--accent-hover); }
  button.secondary { background: #262b38; color: var(--text); border: 1px solid var(--border); }
  button.secondary:hover { background: #313748; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  input[type="text"], input[type="password"] {
    background: #10131c; color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 9px 12px; font-size: 13px; width: 100%;
  }
  .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 10px; }
  .row input { flex: 1; min-width: 220px; }
  .msg { margin-top: 10px; padding: 10px 12px; border-radius: 8px; font-size: 13px; background: #141822; border: 1px solid var(--border); }
  .msg.ok { border-color: rgba(52,211,153,.4); color: var(--ok); }
  .msg.err { border-color: rgba(248,113,113,.4); color: var(--err); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid rgba(255,255,255,.05); }
  th { color: var(--muted); font-weight: 500; }
  a { color: var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Jellyfin2Plex <span id="claimBadge" class="badge">加载中...</span></h1>
    <div style="display:flex;gap:8px;">
      <button class="secondary" onclick="loadStatus()">刷新状态</button>
      <button class="secondary" onclick="postAction('refresh-libraries')">刷新媒体库</button>
    </div>
  </header>

  <div id="tokenBox" class="card" style="display:${requireToken ? 'block' : 'none'};margin-bottom:16px;">
    <h2>管理密码</h2>
    <div class="row">
      <input id="adminToken" type="password" placeholder="输入 ADMIN_TOKEN" />
      <button onclick="saveToken()">确认</button>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>Plex 账号认领（PS5 必须完成）</h2>
    <p style="margin:0 0 10px;font-size:13px;color:var(--muted);">
      PS5 官方 Plex App 需要通过 plex.tv 找到本服务并信任 <code>*.plex.direct</code> 证书。推荐使用下方 OAuth 一键登录认领，或粘贴 <a href="https://plex.tv/claim" target="_blank" rel="noreferrer">plex.tv/claim</a> 的认领码。
    </p>
    <div class="row">
      <button id="btnOauth" onclick="startPin()">通过 Plex 账号一键登录认领 (OAuth PIN)</button>
      <button class="secondary" onclick="postAction('publish')">重新发布连接</button>
      <button class="secondary" onclick="postAction('refresh-cert')">申请/刷新 plex.direct 证书</button>
    </div>
    <div id="pinBox" class="msg" style="display:none;"></div>
    <div class="row" style="margin-top:14px;">
      <input id="claimCode" type="text" placeholder="或输入 claim-xxxxxxxxxxxxxxxxxxxx" />
      <button class="secondary" onclick="submitClaim()">手动认领</button>
    </div>
    <div id="actionMsg" class="msg" style="display:none;"></div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Plex 服务状态</h2>
      <div id="plexInfo"></div>
    </div>
    <div class="card">
      <h2>Jellyfin 源站状态</h2>
      <div id="jfInfo"></div>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>播放与字幕设置</h2>
    <div class="row" style="margin-top:0;">
      <label for="assSubtitleMode" style="font-size:13px;color:var(--muted);white-space:nowrap;">ASS 字幕模式</label>
      <select id="assSubtitleMode" style="background:#10131c;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 12px;font-size:13px;flex:1;min-width:220px;">
        <option value="sidecar">免烧录转外挂 SRT 软字幕（推荐，零 CPU，避免 500）</option>
        <option value="burn">服务端烧录 ASS（保留特效，耗 CPU）</option>
      </select>
      <button class="secondary" onclick="savePlaybackSettings()">保存设置</button>
    </div>
    <div class="row" style="margin-top:12px;">
      <span style="font-size:13px;color:var(--muted);">STRM 探测缓存：<b id="strmProbeCount">0</b> 条</span>
      <button class="secondary" onclick="clearStrmCache()">清空 STRM 探测缓存</button>
    </div>
    <div id="settingsMsg" class="msg" style="display:none;"></div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>哔哩哔哩（Web 正常版，非 TV 大会员） <span id="biliBadge" class="badge">未启用</span></h2>
    <div id="biliInfo" style="margin-bottom:10px;"></div>
    <div class="row">
      <button id="btnBiliQr" onclick="startBiliQr()">扫码登录 B 站</button>
      <button id="btnBiliToggle" class="secondary" onclick="toggleBili()">启用 B 站库</button>
      <button id="btnBiliLogout" class="secondary" style="display:none;" onclick="logoutBili()">退出登录</button>
    </div>
    <div class="row" style="margin-top:12px;">
      <label for="biliQuality" style="font-size:13px;color:var(--muted);white-space:nowrap;">默认画质偏好</label>
      <select id="biliQuality" style="background:#10131c;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 12px;font-size:13px;flex:1;min-width:180px;">
        <option value="120">4K / 最高画质</option>
        <option value="116">1080P60</option>
        <option value="112">1080P 高码率</option>
        <option value="80">1080P 标准</option>
        <option value="64">720P</option>
      </select>
      <button class="secondary" onclick="saveBiliQuality()">保存画质偏好</button>
    </div>
    <div id="biliQrBox" class="msg" style="display:none;text-align:center;"></div>
    <div class="row" style="margin-top:12px;">
      <input id="biliCookieInput" type="password" placeholder="备用：粘贴网页 Cookie（需包含 SESSDATA=...; bili_jct=...）" />
      <button class="secondary" onclick="submitBiliCookie()">保存 Cookie</button>
    </div>
    <div id="biliMsg" class="msg" style="display:none;"></div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>聚合直播（斗鱼 / 虎牙 / 抖音，SimpleLive） <span id="liveBadge" class="badge">未启用</span></h2>
    <div id="liveInfo" style="margin-bottom:10px;"></div>
    <div class="row">
      <button id="btnLiveToggle" class="secondary" onclick="toggleLive()">启用直播库</button>
      <button class="secondary" onclick="loadLiveFavorites()">刷新关注状态</button>
    </div>
    <div class="row" style="margin-top:12px;">
      <select id="liveSearchPlatform" style="background:#10131c;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 12px;font-size:13px;">
        <option value="all">全平台</option>
        <option value="douyu">斗鱼</option>
        <option value="huya">虎牙</option>
        <option value="douyin">抖音</option>
      </select>
      <input id="liveSearchInput" type="text" placeholder="搜索主播名或关键词..." />
      <button class="secondary" onclick="searchLiveRooms()">搜索直播间</button>
    </div>
    <div id="liveSearchWrap" style="display:none;margin-top:10px;">
      <table>
        <thead><tr><th>平台</th><th>主播</th><th>标题</th><th>人气</th><th>操作</th></tr></thead>
        <tbody id="liveSearchBody"></tbody>
      </table>
    </div>
    <div class="row" style="margin-top:12px;">
      <select id="livePlatform" style="background:#10131c;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 12px;font-size:13px;">
        <option value="douyu">斗鱼</option>
        <option value="huya">虎牙</option>
        <option value="douyin">抖音</option>
      </select>
      <input id="liveRoomInput" type="text" placeholder="房间号或直播间链接（如 998 或 https://live.douyin.com/...）" />
      <button onclick="addLiveFavorite()">添加关注</button>
    </div>
    <div class="row" style="margin-top:10px;">
      <input id="liveDouyinCookie" type="password" placeholder="可选：自定义抖音 Cookie（留空则使用默认 ttwid）" />
      <button class="secondary" onclick="submitDouyinCookie()">保存抖音 Cookie</button>
    </div>
    <div id="liveMsg" class="msg" style="display:none;"></div>
    <table style="margin-top:12px;">
      <thead><tr><th>平台</th><th>房间号</th><th>主播/备注</th><th>状态</th><th>操作</th></tr></thead>
      <tbody id="liveFavBody"><tr><td colspan="5" style="color:var(--muted);">暂无关注房间</td></tr></tbody>
    </table>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>已映射媒体库 (Sections)</h2>
    <table>
      <thead><tr><th>ID</th><th>Plex 名称</th><th>类型</th><th>Jellyfin 原库</th></tr></thead>
      <tbody id="secBody"><tr><td colspan="4" style="color:var(--muted);">加载中...</td></tr></tbody>
    </table>
  </div>

  <div class="card">
    <h2>当前播放会话</h2>
    <table>
      <thead><tr><th>片名</th><th>客户端</th><th>模式</th><th>状态</th><th>进度</th></tr></thead>
      <tbody id="sessBody"><tr><td colspan="5" style="color:var(--muted);">暂无活跃会话</td></tr></tbody>
    </table>
  </div>
</div>

<script>
const BASE = ${JSON.stringify(basePath)};
let adminToken = localStorage.getItem('j2p_admin_token') || '';
if (adminToken) {
  const el = document.getElementById('adminToken');
  if (el) el.value = adminToken;
}
let pinPollTimer = null;
let biliPollTimer = null;
let biliCurrentEnabled = false;
let liveCurrentEnabled = false;

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (adminToken) h['X-Admin-Token'] = adminToken;
  return h;
}
function saveToken() {
  adminToken = document.getElementById('adminToken').value.trim();
  localStorage.setItem('j2p_admin_token', adminToken);
  loadStatus();
}
function kv(k, v) {
  return '<div class="kv"><span class="k">' + esc(k) + '</span><span class="v">' + esc(v) + '</span></div>';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function showMsg(id, text, cls) {
  const el = document.getElementById(id);
  el.style.display = 'block';
  el.className = 'msg ' + (cls || '');
  el.innerHTML = text;
}
function fmtMs(ms) {
  const s = Math.floor((ms || 0) / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? h + ':' + pad(m % 60) + ':' + pad(s % 60) : m + ':' + pad(s % 60);
}

async function loadStatus() {
  try {
    const res = await fetch(BASE + '/api/status', { headers: headers() });
    if (res.status === 401) {
      document.getElementById('tokenBox').style.display = 'block';
      document.getElementById('claimBadge').textContent = '需要管理密码';
      return;
    }
    const d = await res.json();
    const badge = document.getElementById('claimBadge');
    if (d.plex.claimed) {
      badge.className = 'badge ok';
      badge.textContent = '已认领: ' + (d.plex.ownerUsername || 'OK');
    } else if (!d.plex.enabled) {
      badge.className = 'badge warn';
      badge.textContent = 'plex.tv 已禁用';
    } else {
      badge.className = 'badge warn';
      badge.textContent = '未认领';
    }

    document.getElementById('plexInfo').innerHTML = [
      kv('服务名称', d.serverName),
      kv('Machine ID', d.plex.machineIdentifier.slice(0, 16) + '...'),
      kv('监听端口', d.plexPort + ' (HTTP+HTTPS)'),
      kv('LAN IP', (d.plex.lanAddresses || []).join(', ') || '-'),
      kv('PubSub 在线', d.plex.presence.connected ? '已连接 (' + (d.plex.presence.host || '') + ')' : '未连接' + (d.plex.presence.lastError ? ' - ' + d.plex.presence.lastError : '')),
      kv('plex.direct 证书', d.plex.certReady ? '已就绪 (' + (d.plex.certSubject || '') + ')' : (d.plex.lastCsrError || '未申请')),
      kv('GDM 局域网发现', d.gdmActive ? '运行中 (UDP 32414)' : '未启用'),
      kv('FFmpeg DASH 分片', d.ffmpegAvailable ? '可用' : '不可用 (回退 HLS fMP4)'),
      kv('已发布地址', (d.plex.publishedUris || []).join(', ') || '-'),
    ].join('');

    document.getElementById('jfInfo').innerHTML = [
      kv('源站地址', d.jellyfin.url),
      kv('服务器名', d.jellyfin.serverName || '-'),
      kv('版本', d.jellyfin.version || '-'),
      kv('映射用户', d.jellyfin.userName || '-'),
      kv('STRM 模式', d.strmMode),
      kv('ASS 字幕模式', d.assSubtitleMode === 'burn' ? '服务端烧录' : '免烧录外挂 SRT'),
    ].join('');

    const assSel = document.getElementById('assSubtitleMode');
    if (assSel && d.assSubtitleMode) assSel.value = d.assSubtitleMode;
    const strmCnt = document.getElementById('strmProbeCount');
    if (strmCnt) strmCnt.textContent = String(d.strmProbeCount || 0);

    if (d.bilibili) {
      const b = d.bilibili;
      biliCurrentEnabled = Boolean(b.enabled);
      const bq = document.getElementById('biliQuality');
      if (bq && b.preferQuality) bq.value = String(b.preferQuality);
      const bb = document.getElementById('biliBadge');
      if (b.loggedIn) {
        bb.className = 'badge ok';
        bb.textContent = '已登录: ' + (b.uname || b.uid || 'OK') + (b.vipLabel ? ' (' + b.vipLabel + ')' : '');
      } else if (b.enabled) {
        bb.className = 'badge warn';
        bb.textContent = '游客模式（画质受限）';
      } else {
        bb.className = 'badge';
        bb.textContent = '未启用';
      }
      document.getElementById('biliInfo').innerHTML = [
        kv('媒体库状态', b.enabled ? ('已启用 (Section ' + (b.sectionId || '-') + ')') : '未启用'),
        kv('当前账号', b.loggedIn ? ((b.uname || '-') + ' / UID ' + (b.uid || '-')) : '未登录'),
        kv('权益等级', b.loggedIn ? (b.vipLabel || '普通会员') : '-'),
      ].join('');
      document.getElementById('btnBiliToggle').textContent = b.enabled ? '停用 B 站库' : '启用 B 站库';
      document.getElementById('btnBiliLogout').style.display = b.loggedIn ? 'inline-block' : 'none';
    }

    if (d.live) {
      const l = d.live;
      liveCurrentEnabled = Boolean(l.enabled);
      const lb = document.getElementById('liveBadge');
      if (l.enabled) {
        lb.className = 'badge ok';
        lb.textContent = '已启用 (关注 ' + (l.favoriteCount || 0) + ')';
      } else {
        lb.className = 'badge';
        lb.textContent = '未启用';
      }
      document.getElementById('liveInfo').innerHTML = [
        kv('媒体库状态', l.enabled ? ('已启用 (Section ' + (l.sectionId || '-') + ')') : '未启用'),
        kv('关注房间数', String(l.favoriteCount || 0)),
        kv('抖音 Cookie', l.hasDouyinCookie ? '已自定义' : '默认 ttwid'),
      ].join('');
      document.getElementById('btnLiveToggle').textContent = l.enabled ? '停用直播库' : '启用直播库';
    }

    const secBody = document.getElementById('secBody');
    if (d.sections.length === 0) {
      secBody.innerHTML = '<tr><td colspan="4" style="color:var(--muted);">暂无媒体库</td></tr>';
    } else {
      secBody.innerHTML = d.sections.map(s =>
        '<tr><td>' + s.sectionId + '</td><td>' + esc(s.title) + '</td><td>' + esc(s.type) + '</td><td>' + esc(s.sourceName) + (s.isSplit ? ' <span class="badge">自动拆分</span>' : '') + '</td></tr>'
      ).join('');
    }

    const sessBody = document.getElementById('sessBody');
    if (!d.sessions || d.sessions.length === 0) {
      sessBody.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">暂无活跃会话</td></tr>';
    } else {
      sessBody.innerHTML = d.sessions.map(s =>
        '<tr><td>' + esc(s.title) + '</td><td>' + esc(s.product + '/' + s.platform) + '</td><td>' + esc(s.mode) + '</td><td>' + esc(s.state) + '</td><td>' + fmtMs(s.positionMs) + ' / ' + fmtMs(s.durationMs) + '</td></tr>'
      ).join('');
    }

    if (d.plex.pendingPin) {
      const p = d.plex.pendingPin;
      if (p.status === 'waiting' || p.status === 'claiming') {
        showMsg('pinBox', '请在浏览器打开链接完成授权：<br><a href="' + esc(p.authUrl) + '" target="_blank" rel="noreferrer">' + esc(p.authUrl) + '</a><br>当前状态：' + esc(p.status));
        if (!pinPollTimer) {
          pinPollTimer = setInterval(loadStatus, 2500);
        }
      } else {
        if (pinPollTimer) { clearInterval(pinPollTimer); pinPollTimer = null; }
        if (p.status === 'claimed') {
          showMsg('pinBox', '认领成功！正在向 plex.tv 注册与申请证书，稍等约 10-30 秒即可在 PS5 Plex 中看到本服务器。', 'ok');
        } else {
          showMsg('pinBox', 'PIN 状态：' + esc(p.status) + (p.error ? ' - ' + esc(p.error) : ''), 'err');
        }
      }
    }
  } catch (e) {
    showMsg('actionMsg', '加载失败：' + esc(e.message), 'err');
  }
}

async function startPin() {
  try {
    const res = await fetch(BASE + '/api/pin/start', { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    window.open(d.authUrl, '_blank', 'noopener');
    showMsg('pinBox', '已创建授权请求！若浏览器未自动打开，请点击：<br><a href="' + esc(d.authUrl) + '" target="_blank" rel="noreferrer">' + esc(d.authUrl) + '</a><br>等待您授权中...');
    if (pinPollTimer) clearInterval(pinPollTimer);
    pinPollTimer = setInterval(loadStatus, 2500);
  } catch (e) {
    showMsg('actionMsg', '发起 OAuth 失败：' + esc(e.message), 'err');
  }
}

async function submitClaim() {
  const code = document.getElementById('claimCode').value.trim();
  if (!code) return;
  try {
    const res = await fetch(BASE + '/api/claim', { method: 'POST', headers: headers(), body: JSON.stringify({ claimToken: code }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('actionMsg', '认领成功！', 'ok');
    document.getElementById('claimCode').value = '';
    loadStatus();
  } catch (e) {
    showMsg('actionMsg', '认领失败：' + esc(e.message), 'err');
  }
}

async function postAction(action) {
  try {
    const res = await fetch(BASE + '/api/' + action, { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('actionMsg', esc(d.message || '操作已完成'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('actionMsg', '操作失败：' + esc(e.message), 'err');
  }
}

async function startBiliQr() {
  try {
    if (biliPollTimer) { clearInterval(biliPollTimer); biliPollTimer = null; }
    const res = await fetch(BASE + '/api/bilibili/qr/start', { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    const box = document.getElementById('biliQrBox');
    box.style.display = 'block';
    box.className = 'msg';
    box.innerHTML = '<div style="display:inline-block;padding:10px;background:#fff;border-radius:8px;margin-bottom:8px;">' + d.svg + '</div><div>请使用手机 <b>哔哩哔哩 App</b> 扫码登录</div>';
    biliPollTimer = setInterval(async () => {
      try {
        const pr = await fetch(BASE + '/api/bilibili/qr/poll?key=' + encodeURIComponent(d.qrcodeKey), { headers: headers() });
        const pd = await pr.json();
        if (pd.status === 'confirmed') {
          clearInterval(biliPollTimer); biliPollTimer = null;
          box.style.display = 'none';
          showMsg('biliMsg', esc(pd.message || 'B 站登录成功！请在 PS5 Plex 刷新即可看到「哔哩哔哩」媒体库。'), 'ok');
          loadStatus();
        } else if (pd.status === 'expired' || pd.status === 'error') {
          clearInterval(biliPollTimer); biliPollTimer = null;
          showMsg('biliMsg', esc(pd.message || '二维码已失效'), 'err');
        } else if (pd.status === 'scanned') {
          showMsg('biliMsg', esc(pd.message || '已扫码，请在手机确认'), '');
        }
      } catch (err) {
        // ignore transient poll glitch
      }
    }, 2000);
  } catch (e) {
    showMsg('biliMsg', '获取二维码失败：' + esc(e.message), 'err');
  }
}

async function submitBiliCookie() {
  const cookie = document.getElementById('biliCookieInput').value.trim();
  if (!cookie) return;
  try {
    const res = await fetch(BASE + '/api/bilibili/cookie', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ cookie }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    document.getElementById('biliCookieInput').value = '';
    showMsg('biliMsg', 'Cookie 保存并验证成功！', 'ok');
    loadStatus();
  } catch (e) {
    showMsg('biliMsg', '保存失败：' + esc(e.message), 'err');
  }
}

async function toggleBili() {
  try {
    const res = await fetch(BASE + '/api/bilibili/toggle', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ enabled: !biliCurrentEnabled }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('biliMsg', esc(d.message || '已更新'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('biliMsg', '操作失败：' + esc(e.message), 'err');
  }
}

async function logoutBili() {
  try {
    if (biliPollTimer) { clearInterval(biliPollTimer); biliPollTimer = null; }
    const res = await fetch(BASE + '/api/bilibili/logout', { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    document.getElementById('biliQrBox').style.display = 'none';
    showMsg('biliMsg', '已退出 B 站账号', 'ok');
    loadStatus();
  } catch (e) {
    showMsg('biliMsg', '退出失败：' + esc(e.message), 'err');
  }
}

async function toggleLive() {
  try {
    const res = await fetch(BASE + '/api/live/toggle', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ enabled: !liveCurrentEnabled }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('liveMsg', esc(d.message || '已更新'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('liveMsg', '操作失败：' + esc(e.message), 'err');
  }
}

async function loadLiveFavorites() {
  try {
    const res = await fetch(BASE + '/api/live/favorites', { headers: headers() });
    if (!res.ok) return;
    const d = await res.json();
    const body = document.getElementById('liveFavBody');
    const list = d.favorites || [];
    if (list.length === 0) {
      body.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">暂无关注房间</td></tr>';
      return;
    }
    const label = p => p === 'douyu' ? '斗鱼' : p === 'huya' ? '虎牙' : '抖音';
    body.innerHTML = list.map(f => {
      const st = f.detail ? (f.detail.status ? '<span class="badge ok">直播中 ' + (f.detail.online || 0) + '</span>' : '<span class="badge">未开播</span>') : '<span class="badge err">获取失败</span>';
      const name = (f.detail && f.detail.userName) || f.note || f.roomId;
      return '<tr><td>' + label(f.platform) + '</td><td>' + esc(f.roomId) + '</td><td>' + esc(name) + '</td><td>' + st + '</td><td><button class="secondary" style="padding:4px 8px;font-size:12px;" data-p="' + esc(f.platform) + '" data-r="' + esc(f.roomId) + '" onclick="removeLiveFavorite(this.dataset.p, this.dataset.r)">删除</button></td></tr>';
    }).join('');
  } catch (e) {
    // ignore
  }
}

async function addLiveFavorite() {
  const platform = document.getElementById('livePlatform').value;
  const input = document.getElementById('liveRoomInput').value.trim();
  if (!input) return;
  try {
    const res = await fetch(BASE + '/api/live/favorites', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ platform, input }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    document.getElementById('liveRoomInput').value = '';
    showMsg('liveMsg', '已关注：' + esc((d.detail && d.detail.userName) || d.favorite.roomId), 'ok');
    loadStatus();
    loadLiveFavorites();
  } catch (e) {
    showMsg('liveMsg', '添加失败：' + esc(e.message), 'err');
  }
}

async function removeLiveFavorite(platform, roomId) {
  try {
    const res = await fetch(BASE + '/api/live/favorites?platform=' + encodeURIComponent(platform) + '&roomId=' + encodeURIComponent(roomId), {
      method: 'DELETE',
      headers: headers(),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('liveMsg', '已删除关注房间', 'ok');
    loadStatus();
    loadLiveFavorites();
  } catch (e) {
    showMsg('liveMsg', '删除失败：' + esc(e.message), 'err');
  }
}

async function submitDouyinCookie() {
  const cookie = document.getElementById('liveDouyinCookie').value.trim();
  try {
    const res = await fetch(BASE + '/api/live/cookie', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ cookie }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    document.getElementById('liveDouyinCookie').value = '';
    showMsg('liveMsg', cookie ? '抖音 Cookie 已保存' : '已重置为默认 ttwid', 'ok');
    loadStatus();
  } catch (e) {
    showMsg('liveMsg', '保存失败：' + esc(e.message), 'err');
  }
}

async function savePlaybackSettings() {
  const mode = document.getElementById('assSubtitleMode').value;
  try {
    const res = await fetch(BASE + '/api/settings/playback', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ assSubtitleMode: mode }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('settingsMsg', esc(d.message || '设置已保存'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('settingsMsg', '保存失败：' + esc(e.message), 'err');
  }
}

async function clearStrmCache() {
  try {
    const res = await fetch(BASE + '/api/strm/clear-cache', { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('settingsMsg', esc(d.message || '已清空 STRM 探测缓存'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('settingsMsg', '操作失败：' + esc(e.message), 'err');
  }
}

async function saveBiliQuality() {
  const quality = Number(document.getElementById('biliQuality').value);
  try {
    const res = await fetch(BASE + '/api/bilibili/quality', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ quality }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('biliMsg', esc(d.message || '画质偏好已保存'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('biliMsg', '保存失败：' + esc(e.message), 'err');
  }
}

async function searchLiveRooms() {
  const platform = document.getElementById('liveSearchPlatform').value;
  const q = document.getElementById('liveSearchInput').value.trim();
  if (!q) return;
  const wrap = document.getElementById('liveSearchWrap');
  const body = document.getElementById('liveSearchBody');
  wrap.style.display = 'block';
  body.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">搜索中...</td></tr>';
  try {
    const res = await fetch(BASE + '/api/live/search?platform=' + encodeURIComponent(platform) + '&q=' + encodeURIComponent(q), {
      headers: headers(),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    const list = d.rooms || [];
    if (list.length === 0) {
      body.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">未找到相关直播间</td></tr>';
      return;
    }
    const label = p => p === 'douyu' ? '斗鱼' : p === 'huya' ? '虎牙' : '抖音';
    body.innerHTML = list.map(r =>
      '<tr><td>' + label(r.platform) + '</td><td>' + esc(r.userName || r.roomId) + '</td><td>' + esc(r.title || '') + '</td><td>' + esc(r.online || 0) + '</td><td><button class="secondary" style="padding:4px 8px;font-size:12px;" data-p="' + esc(r.platform) + '" data-r="' + esc(r.roomId) + '" data-n="' + esc(r.userName || r.roomId) + '" onclick="quickAddLiveFavorite(this.dataset.p, this.dataset.r, this.dataset.n)">关注</button></td></tr>'
    ).join('');
  } catch (e) {
    body.innerHTML = '<tr><td colspan="5" style="color:var(--err);">搜索失败：' + esc(e.message) + '</td></tr>';
  }
}

async function quickAddLiveFavorite(platform, roomId, note) {
  try {
    const res = await fetch(BASE + '/api/live/favorites', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ platform, input: platform + ':' + roomId, note }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('liveMsg', '已关注：' + esc((d.detail && d.detail.userName) || note || roomId), 'ok');
    loadStatus();
    loadLiveFavorites();
  } catch (e) {
    showMsg('liveMsg', '关注失败：' + esc(e.message), 'err');
  }
}

loadStatus();
loadLiveFavorites();
</script>
</body>
</html>`;
}

/** The admin server's request listener. No request, however malformed, may throw out of it. */
export function createAdminHandler(ctx: AdminContext): RequestListener {
  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = parseRequestUrl(req);
    const pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    const handled = await handleAdminRequest(req, res, pathname, '', ctx);
    if (!handled && !res.headersSent) {
      res.statusCode = 404;
      res.end('Not Found');
    }
  };

  return (req, res) => {
    void serve(req, res).catch((err) => {
      if (err instanceof BadRequestError) {
        log.debug('Bad request', { method: req.method, err: err.message });
        answerFailure(res, 400);
        return;
      }
      log.error('Unhandled admin request error', {
        method: req.method,
        // Without the query, which may carry a token.
        path: req.url?.split('?')[0],
        err: err instanceof Error ? err.message : String(err),
      });
      answerFailure(res, 500);
    });
  };
}

export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  basePath: string,
  ctx: AdminContext,
): Promise<boolean> {
  const url = parseRequestUrl(req);
  const subPath = basePath ? rawPathname.slice(basePath.length) || '/' : rawPathname || '/';

  if (subPath === '/' || subPath === '/index.html') {
    const html = buildHtml(basePath, Boolean(ctx.deps.config.adminToken));
    const buf = Buffer.from(html, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
    return true;
  }

  if (!subPath.startsWith('/api/')) {
    return false;
  }

  if (!checkAdminAuth(req, url, ctx.deps.config.adminToken)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }

  try {
    if (subPath === '/api/status' && req.method === 'GET') {
      const info = ctx.deps.jellyfin.getCachedSystemInfo();
      const user = ctx.deps.jellyfin.getResolvedUser();
      sendJson(res, 200, {
        serverName: ctx.deps.config.plexServerName,
        plexPort: ctx.deps.config.plexPort,
        strmMode: ctx.deps.config.strmMode,
        assSubtitleMode: ctx.deps.store.getState().assSubtitleMode ?? ctx.deps.config.assSubtitleMode,
        strmProbeCount: getStrmProbeCacheCount(ctx.deps.config.dataDir),
        ffmpegAvailable: isFfmpegAvailable(),
        gdmActive: ctx.gdm?.isActive() ?? false,
        realCertLoaded: ctx.hasRealCert(),
        plex: ctx.deps.registrar.getStatus(),
        jellyfin: {
          url: ctx.deps.config.jellyfinUrl,
          serverName: info?.ServerName,
          version: info?.Version,
          userId: user.id,
          userName: user.name,
        },
        bilibili: ctx.deps.bilibili.getPublicStatus(),
        live: ctx.deps.live.getPublicStatus(),
        sections: ctx.deps.store.getSections(),
        sessions: Array.from(ctx.deps.activeSessions.values()),
      });
      return true;
    }

    if (subPath === '/api/pin/start' && req.method === 'POST') {
      const pin = await ctx.deps.registrar.startPinClaim();
      sendJson(res, 200, pin);
      return true;
    }

    if (subPath === '/api/claim' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const token = String(body.claimToken ?? '').trim();
      await ctx.deps.registrar.claimWithCode(token);
      sendJson(res, 200, { ok: true, message: '认领成功' });
      return true;
    }

    if (subPath === '/api/publish' && req.method === 'POST') {
      await ctx.deps.registrar.publishNow();
      sendJson(res, 200, { ok: true, message: '已重新发布连接信息到 plex.tv' });
      return true;
    }

    if (subPath === '/api/refresh-cert' && req.method === 'POST') {
      const ok = await ctx.deps.registrar.refreshCertificate(true);
      sendJson(res, ok ? 200 : 500, {
        ok,
        message: ok ? 'plex.direct 证书已获取并热重载' : '证书申请失败，请查看日志或状态提示',
      });
      return true;
    }

    if (subPath === '/api/refresh-libraries' && req.method === 'POST') {
      ctx.deps.jellyfin.invalidateCache();
      await ctx.deps.jellyfin.refreshSections(true);
      ctx.deps.bilibili.syncSection();
      ctx.deps.live.syncSection();
      const sections = ctx.deps.store.getSections();
      sendJson(res, 200, { ok: true, message: `已刷新 ${sections.length} 个媒体库`, sections });
      return true;
    }

    if (subPath === '/api/bilibili/qr/start' && req.method === 'POST') {
      const qr = await ctx.deps.bilibili.startQrLogin();
      sendJson(res, 200, qr);
      return true;
    }

    if (subPath === '/api/bilibili/qr/poll' && req.method === 'GET') {
      const key = url.searchParams.get('key') ?? '';
      const result = await ctx.deps.bilibili.pollQrLogin(key);
      if (result.status === 'confirmed') {
        void ctx.deps.registrar.publishNow().catch(() => {});
      }
      sendJson(res, 200, result);
      return true;
    }

    if (subPath === '/api/bilibili/cookie' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const user = await ctx.deps.bilibili.setManualCookie(String(body.cookie ?? ''));
      void ctx.deps.registrar.publishNow().catch(() => {});
      sendJson(res, 200, { ok: true, user });
      return true;
    }

    if (subPath === '/api/bilibili/toggle' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const enabled = Boolean(body.enabled);
      const user = ctx.deps.bilibili.setEnabled(enabled);
      void ctx.deps.registrar.publishNow().catch(() => {});
      sendJson(res, 200, { ok: true, message: enabled ? '已启用哔哩哔哩媒体库' : '已停用哔哩哔哩媒体库', user });
      return true;
    }

    if (subPath === '/api/bilibili/logout' && req.method === 'POST') {
      const user = ctx.deps.bilibili.logout();
      void ctx.deps.registrar.publishNow().catch(() => {});
      sendJson(res, 200, { ok: true, user });
      return true;
    }

    if (subPath === '/api/live/toggle' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const enabled = Boolean(body.enabled);
      const live = ctx.deps.live.setEnabled(enabled);
      void ctx.deps.registrar.publishNow().catch(() => {});
      sendJson(res, 200, { ok: true, message: enabled ? '已启用聚合直播媒体库' : '已停用聚合直播媒体库', live });
      return true;
    }

    if (subPath === '/api/live/favorites' && req.method === 'GET') {
      const favorites = await ctx.deps.live.getLiveFavoritesWithStatus();
      sendJson(res, 200, { ok: true, favorites });
      return true;
    }

    if (subPath === '/api/live/favorites' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawPlatform = String(body.platform ?? '').trim().toLowerCase();
      const fallback: LivePlatform | undefined = isLivePlatform(rawPlatform) ? rawPlatform : undefined;
      const input = String(body.input ?? body.roomId ?? '').trim();
      const note = body.note ? String(body.note) : undefined;
      const added = await ctx.deps.live.addFavorite(input, fallback, note);
      void ctx.deps.registrar.publishNow().catch(() => {});
      sendJson(res, 200, { ok: true, ...added });
      return true;
    }

    if (subPath === '/api/live/favorites' && req.method === 'DELETE') {
      const rawPlatform = (url.searchParams.get('platform') ?? '').trim().toLowerCase();
      const roomId = (url.searchParams.get('roomId') ?? '').trim();
      if (!isLivePlatform(rawPlatform) || !roomId) {
        sendJson(res, 400, { error: 'Invalid platform or roomId' });
        return true;
      }
      const removed = ctx.deps.live.removeFavorite(rawPlatform, roomId);
      void ctx.deps.registrar.publishNow().catch(() => {});
      sendJson(res, 200, { ok: removed });
      return true;
    }

    if (subPath === '/api/settings/playback' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const mode = String(body.assSubtitleMode ?? '').trim().toLowerCase() === 'burn' ? 'burn' : 'sidecar';
      ctx.deps.store.updateState({ assSubtitleMode: mode });
      sendJson(res, 200, {
        ok: true,
        assSubtitleMode: mode,
        message: mode === 'burn' ? '已切换为服务端烧录 ASS' : '已切换为免烧录外挂 SRT 软字幕',
      });
      return true;
    }

    if (subPath === '/api/strm/clear-cache' && req.method === 'POST') {
      clearStrmProbeCache(ctx.deps.config.dataDir);
      sendJson(res, 200, { ok: true, message: '已清空 STRM 探测缓存', strmProbeCount: 0 });
      return true;
    }

    if (subPath === '/api/bilibili/quality' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const quality = Number(body.quality);
      const user = ctx.deps.bilibili.setPreferredQuality(quality);
      sendJson(res, 200, { ok: true, message: 'B 站默认画质偏好已保存', user });
      return true;
    }

    if (subPath === '/api/live/search' && req.method === 'GET') {
      const rawPlatform = (url.searchParams.get('platform') ?? 'all').trim().toLowerCase();
      const platform: LivePlatform | 'all' = isLivePlatform(rawPlatform) ? rawPlatform : 'all';
      const q = (url.searchParams.get('q') ?? url.searchParams.get('keyword') ?? '').trim();
      if (!q) {
        sendJson(res, 200, { ok: true, rooms: [] });
        return true;
      }
      const rooms = await ctx.deps.live.searchByPlatform(platform, q, 24);
      sendJson(res, 200, { ok: true, rooms });
      return true;
    }

    if (subPath === '/api/live/cookie' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const live = ctx.deps.live.setDouyinCookie(String(body.cookie ?? ''));
      sendJson(res, 200, { ok: true, live });
      return true;
    }

    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}
