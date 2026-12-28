import type { IncomingMessage, ServerResponse } from 'node:http';
import { isFfmpegAvailable } from '../plex/playback/dashManager.js';
import { clearStrmProbeCache, getStrmProbeCacheCount } from '../plex/playback/strmProbe.js';
import type { PlexDeps } from '../plex/types.js';
import type { GdmResponder } from '../plextv/gdm.js';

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

loadStatus();
</script>
</body>
</html>`;
}

export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  basePath: string,
  ctx: AdminContext,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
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
      const sections = ctx.deps.store.getSections();
      sendJson(res, 200, { ok: true, message: `已刷新 ${sections.length} 个媒体库`, sections });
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

    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}
