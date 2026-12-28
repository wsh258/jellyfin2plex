import crypto from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { createLogger, redactText } from '../logger.js';
import { isSameOrigin } from '../net/origin.js';
import { answerFailure, BadRequestError, parseRequestUrl } from '../net/requestTarget.js';
import { AddressBuckets } from '../net/tokenBucket.js';
import { isFfmpegAvailable } from '../plex/playback/dashManager.js';
import { clearStrmProbeCache, getStrmProbeCacheCount } from '../plex/playback/strmProbe.js';
import type { PlexDeps } from '../plex/types.js';
import { PlexTvDisabledError } from '../plextv/client.js';
import type { GdmResponder } from '../plextv/gdm.js';
import { ClaimRefusedError, NotClaimedError } from '../plextv/registrar.js';

const log = createLogger('admin');

export interface AdminContext {
  deps: PlexDeps;
  gdm?: GdmResponder;
  hasRealCert: () => boolean;
  adminToken: string;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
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

function tokensMatch(presented: string, expected: string): boolean {
  // Hashing first gives equal-length inputs, so the comparison time does not depend on the token.
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(presented), digest(expected));
}

// Slows token guessing: each wrong token costs one, and requests without one or with the right one nothing.
const ADMIN_FAILURES = { burst: 10, refillMs: 6000 };
const FAILING_ADDRESSES_MAX = 1000;
const adminFailures = new WeakMap<AdminContext, AddressBuckets>();

type AdminAuth = { status: 200 } | { status: 401 } | { status: 429; retryAfterSec: number };

function checkAdminAuth(req: IncomingMessage, ctx: AdminContext): AdminAuth {
  const auth = req.headers.authorization ?? '';
  const header = req.headers['x-admin-token'];
  const presented = [
    auth.startsWith('Bearer ') ? auth.slice(7).trim() : '',
    typeof header === 'string' ? header : '',
  ].filter(Boolean);
  if (!ctx.adminToken || presented.length === 0) return { status: 401 };

  let failures = adminFailures.get(ctx);
  if (!failures) {
    failures = new AddressBuckets(ADMIN_FAILURES, FAILING_ADDRESSES_MAX);
    adminFailures.set(ctx, failures);
  }
  const address = req.socket.remoteAddress ?? '';
  const bucket = failures.get(address, Date.now());
  // Not compared at all once empty, so that a guess made now tells nothing.
  if (bucket.left < 1) {
    return { status: 429, retryAfterSec: Math.ceil(((1 - bucket.left) * ADMIN_FAILURES.refillMs) / 1000) };
  }
  if (presented.some((token) => tokensMatch(token, ctx.adminToken))) return { status: 200 };
  bucket.left -= 1;
  failures.set(address, bucket);
  return { status: 401 };
}

function isJsonContentType(req: IncomingMessage): boolean {
  return (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

function buildHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Jellyfin2Plex Admin</title>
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
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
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
    <h1>Jellyfin2Plex <span id="claimBadge" class="badge">Loading...</span></h1>
    <div style="display:flex;gap:8px;">
      <button id="btnRefresh" class="secondary">Refresh status</button>
      <button id="btnLibraries" class="secondary">Refresh libraries</button>
    </div>
  </header>

  <div id="tokenBox" class="card" style="display:none;margin-bottom:16px;">
    <h2>Admin token</h2>
    <p style="margin:0;font-size:13px;color:var(--muted);">
      Enter the value of <code>ADMIN_TOKEN</code>. If you did not set one, it was generated on first start: read the <code>admin-token</code> file in the data directory (<code>/data</code> in Docker), or see the log of that first start.
    </p>
    <div class="row">
      <input id="adminToken" type="password" placeholder="Admin token" />
      <button id="btnToken">Confirm</button>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>Claim with your Plex account (required for PS5)</h2>
    <p style="margin:0 0 10px;font-size:13px;color:var(--muted);">
      The official PS5 Plex app needs to find this server through plex.tv and trust its <code>*.plex.direct</code> certificate. Use the one-click OAuth claim below (recommended), or paste a claim code from <a href="https://plex.tv/claim" target="_blank" rel="noreferrer">plex.tv/claim</a>.
    </p>
    <div class="row">
      <button id="btnOauth">Claim with Plex login (OAuth PIN)</button>
      <button id="btnPublish" class="secondary">Republish connection</button>
      <button id="btnCert" class="secondary">Request/renew plex.direct certificate</button>
      <button id="btnUnclaim" class="secondary" style="display:none;">Unclaim server</button>
    </div>
    <div id="pinBox" class="msg" style="display:none;"></div>
    <div class="row" style="margin-top:14px;">
      <input id="claimCode" type="text" placeholder="Or enter claim-xxxxxxxxxxxxxxxxxxxx" />
      <button id="btnClaim" class="secondary">Claim manually</button>
    </div>
    <div id="actionMsg" class="msg" style="display:none;"></div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Plex server status</h2>
      <div id="plexInfo"></div>
    </div>
    <div class="card">
      <h2>Jellyfin server status</h2>
      <div id="jfInfo"></div>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>Playback and subtitle settings</h2>
    <div class="row" style="margin-top:0;">
      <label for="assSubtitleMode" style="font-size:13px;color:var(--muted);white-space:nowrap;">ASS subtitle mode</label>
      <select id="assSubtitleMode" style="background:#10131c;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 12px;font-size:13px;flex:1;min-width:220px;">
        <option value="sidecar">External SRT soft subtitles, no burn-in (recommended: no CPU cost, avoids 500 errors)</option>
        <option value="burn">Burn in ASS on the server (keeps effects, uses CPU)</option>
      </select>
      <button id="btnSettings" class="secondary">Save settings</button>
    </div>
    <div class="row" style="margin-top:12px;">
      <span style="font-size:13px;color:var(--muted);">STRM probe cache entries: <b id="strmProbeCount">0</b></span>
      <button id="btnClearStrm" class="secondary">Clear STRM probe cache</button>
    </div>
    <div id="settingsMsg" class="msg" style="display:none;"></div>
  </div>

  <div class="card" style="margin-bottom:16px;">
    <h2>Mapped libraries (sections)</h2>
    <table>
      <thead><tr><th>ID</th><th>Plex name</th><th>Type</th><th>Jellyfin library</th></tr></thead>
      <tbody id="secBody"><tr><td colspan="4" style="color:var(--muted);">Loading...</td></tr></tbody>
    </table>
  </div>

  <div class="card">
    <h2>Current playback sessions</h2>
    <table>
      <thead><tr><th>Title</th><th>Client</th><th>Mode</th><th>State</th><th>Progress</th></tr></thead>
      <tbody id="sessBody"><tr><td colspan="5" style="color:var(--muted);">No active sessions</td></tr></tbody>
    </table>
  </div>
</div>

<script nonce="${nonce}">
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
    const res = await fetch('/api/status', { headers: headers() });
    if (res.status === 401) {
      document.getElementById('tokenBox').style.display = 'block';
      document.getElementById('claimBadge').className = 'badge warn';
      document.getElementById('claimBadge').textContent = 'Admin token required';
      if (pinPollTimer) { clearInterval(pinPollTimer); pinPollTimer = null; }
      return;
    }
    const d = await res.json();
    if (res.status === 429) {
      document.getElementById('tokenBox').style.display = 'block';
      document.getElementById('claimBadge').className = 'badge warn';
      document.getElementById('claimBadge').textContent = 'Try again later';
    }
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    document.getElementById('tokenBox').style.display = 'none';
    document.getElementById('btnUnclaim').style.display = d.plex.claimed ? '' : 'none';
    const plexTvOff = !d.plex.enabled;
    document.getElementById('btnOauth').disabled = plexTvOff || d.plex.claimed;
    document.getElementById('btnClaim').disabled = plexTvOff || d.plex.claimed;
    document.getElementById('btnPublish').disabled = plexTvOff;
    document.getElementById('btnCert').disabled = plexTvOff;
    const badge = document.getElementById('claimBadge');
    if (plexTvOff) {
      badge.className = 'badge warn';
      badge.textContent = (d.plex.claimed ? 'Claimed: ' + (d.plex.ownerUsername || 'OK') + ', ' : '') + 'plex.tv disabled';
    } else if (d.plex.claimed) {
      badge.className = 'badge ok';
      badge.textContent = 'Claimed: ' + (d.plex.ownerUsername || 'OK');
    } else {
      badge.className = 'badge warn';
      badge.textContent = 'Not claimed';
    }

    document.getElementById('plexInfo').innerHTML = [
      kv('Server name', d.serverName),
      kv('Machine ID', d.plex.machineIdentifier.slice(0, 16) + '...'),
      kv('Listening port', d.plexPort + ' (HTTP+HTTPS)'),
      kv('LAN IP', (d.plex.lanAddresses || []).join(', ') || '-'),
      kv('plex.tv', plexTvOff ? 'Disabled (ENABLE_PLEX_TV is off)' : 'Enabled'),
      kv('PubSub online', d.plex.presence.connected ? 'Connected (' + (d.plex.presence.host || '') + ')' : 'Not connected' + (d.plex.presence.lastError ? ' - ' + d.plex.presence.lastError : '')),
      kv('plex.direct certificate', d.plex.certReady ? 'Ready (' + (d.plex.certSubject || '') + ')' : (d.plex.lastCsrError || 'Not requested')),
      kv('GDM LAN discovery', d.gdmActive ? 'Running (UDP 32414)' : 'Disabled'),
      kv('FFmpeg DASH segmenting', d.ffmpegAvailable ? 'Available' : 'Unavailable (falling back to HLS fMP4)'),
      kv('Published addresses', (d.plex.publishedUris || []).join(', ') || '-'),
    ].join('');

    document.getElementById('jfInfo').innerHTML = [
      kv('Server URL', d.jellyfin.url),
      kv('Server name', d.jellyfin.serverName || '-'),
      kv('Version', d.jellyfin.version || '-'),
      kv('Mapped user', d.jellyfin.userName || '-'),
      kv('STRM mode', d.strmMode),
      kv('ASS subtitle mode', d.assSubtitleMode === 'burn' ? 'Server burn-in' : 'External SRT (no burn-in)'),
    ].join('');

    const assSel = document.getElementById('assSubtitleMode');
    if (assSel && d.assSubtitleMode) assSel.value = d.assSubtitleMode;
    const strmCnt = document.getElementById('strmProbeCount');
    if (strmCnt) strmCnt.textContent = String(d.strmProbeCount || 0);

    const secBody = document.getElementById('secBody');
    if (d.sections.length === 0) {
      secBody.innerHTML = '<tr><td colspan="4" style="color:var(--muted);">No libraries</td></tr>';
    } else {
      secBody.innerHTML = d.sections.map(s =>
        '<tr><td>' + s.sectionId + '</td><td>' + esc(s.title) + '</td><td>' + esc(s.type) + '</td><td>' + esc(s.sourceName) + (s.isSplit ? ' <span class="badge">Auto-split</span>' : '') + '</td></tr>'
      ).join('');
    }

    const sessBody = document.getElementById('sessBody');
    if (!d.sessions || d.sessions.length === 0) {
      sessBody.innerHTML = '<tr><td colspan="5" style="color:var(--muted);">No active sessions</td></tr>';
    } else {
      sessBody.innerHTML = d.sessions.map(s =>
        '<tr><td>' + esc(s.title) + '</td><td>' + esc(s.product + '/' + s.platform) + '</td><td>' + esc(s.mode) + '</td><td>' + esc(s.state) + '</td><td>' + fmtMs(s.positionMs) + ' / ' + fmtMs(s.durationMs) + '</td></tr>'
      ).join('');
    }

    if (d.plex.pendingPin) {
      const p = d.plex.pendingPin;
      if (p.status === 'waiting' || p.status === 'claiming') {
        showMsg('pinBox', 'Open this link in your browser to authorise:<br><a href="' + esc(p.authUrl) + '" target="_blank" rel="noreferrer">' + esc(p.authUrl) + '</a><br>Current status: ' + esc(p.status));
        if (!pinPollTimer) {
          pinPollTimer = setInterval(loadStatus, 2500);
        }
      } else {
        if (pinPollTimer) { clearInterval(pinPollTimer); pinPollTimer = null; }
        if (p.status === 'claimed') {
          showMsg('pinBox', 'Claimed. Registering with plex.tv and requesting a certificate; the server should appear in Plex on your PS5 in about 10-30 seconds.', 'ok');
        } else {
          showMsg('pinBox', 'PIN status: ' + esc(p.status) + (p.error ? ' - ' + esc(p.error) : ''), 'err');
        }
      }
    } else {
      if (pinPollTimer) { clearInterval(pinPollTimer); pinPollTimer = null; }
      document.getElementById('pinBox').style.display = 'none';
    }
  } catch (e) {
    showMsg('actionMsg', 'Failed to load: ' + esc(e.message), 'err');
  }
}

async function startPin() {
  try {
    const res = await fetch('/api/pin/start', { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    window.open(d.authUrl, '_blank', 'noopener');
    showMsg('pinBox', 'Authorisation request created. If your browser did not open it, click:<br><a href="' + esc(d.authUrl) + '" target="_blank" rel="noreferrer">' + esc(d.authUrl) + '</a><br>Waiting for you to authorise...');
    if (pinPollTimer) clearInterval(pinPollTimer);
    pinPollTimer = setInterval(loadStatus, 2500);
  } catch (e) {
    showMsg('actionMsg', 'Could not start OAuth: ' + esc(e.message), 'err');
  }
}

async function submitClaim() {
  const code = document.getElementById('claimCode').value.trim();
  if (!code) return;
  try {
    const res = await fetch('/api/claim', { method: 'POST', headers: headers(), body: JSON.stringify({ claimToken: code }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('actionMsg', 'Claimed successfully.', 'ok');
    document.getElementById('claimCode').value = '';
    loadStatus();
  } catch (e) {
    showMsg('actionMsg', 'Claim failed: ' + esc(e.message), 'err');
  }
}

function unclaim() {
  if (confirm('Unclaim this server? Plex clients signed in with the current account will lose access until it is claimed again.')) {
    postAction('unclaim');
  }
}

async function postAction(action) {
  try {
    const res = await fetch('/api/' + action, { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('actionMsg', esc(d.message || 'Done'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('actionMsg', 'Action failed: ' + esc(e.message), 'err');
  }
}

async function savePlaybackSettings() {
  const mode = document.getElementById('assSubtitleMode').value;
  try {
    const res = await fetch('/api/settings/playback', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ assSubtitleMode: mode }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('settingsMsg', esc(d.message || 'Settings saved'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('settingsMsg', 'Save failed: ' + esc(e.message), 'err');
  }
}

async function clearStrmCache() {
  try {
    const res = await fetch('/api/strm/clear-cache', { method: 'POST', headers: headers() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    showMsg('settingsMsg', esc(d.message || 'STRM probe cache cleared'), 'ok');
    loadStatus();
  } catch (e) {
    showMsg('settingsMsg', 'Action failed: ' + esc(e.message), 'err');
  }
}

// Listeners rather than onclick attributes, which the Content-Security-Policy blocks.
document.getElementById('btnRefresh').addEventListener('click', loadStatus);
document.getElementById('btnLibraries').addEventListener('click', () => postAction('refresh-libraries'));
document.getElementById('btnToken').addEventListener('click', saveToken);
document.getElementById('btnOauth').addEventListener('click', startPin);
document.getElementById('btnPublish').addEventListener('click', () => postAction('publish'));
document.getElementById('btnCert').addEventListener('click', () => postAction('refresh-cert'));
document.getElementById('btnUnclaim').addEventListener('click', unclaim);
document.getElementById('btnClaim').addEventListener('click', submitClaim);
document.getElementById('btnSettings').addEventListener('click', savePlaybackSettings);
document.getElementById('btnClearStrm').addEventListener('click', clearStrmCache);

loadStatus();
</script>
</body>
</html>`;
}

/** The page holds the admin token: nothing may be loaded into it from elsewhere, and nothing may frame it. */
function sendPage(res: ServerResponse): void {
  const nonce = crypto.randomBytes(16).toString('base64');
  const buf = Buffer.from(buildHtml(nonce), 'utf8');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', buf.length);
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; ` +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
}

export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  ctx: AdminContext,
): Promise<boolean> {
  const subPath = pathname || '/';

  if (subPath === '/' || subPath === '/index.html') {
    sendPage(res);
    return true;
  }

  if (!subPath.startsWith('/api/')) {
    return false;
  }

  const auth = checkAdminAuth(req, ctx);
  if (auth.status === 429) {
    res.setHeader('Retry-After', auth.retryAfterSec);
    sendJson(res, 429, {
      error: `Too many wrong admin tokens from your address. Try again in ${auth.retryAfterSec} seconds.`,
    });
    return true;
  }
  if (auth.status === 401) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }

  // Block cross-site requests, including "simple" POSTs that browsers send without a preflight.
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (!isSameOrigin(req)) {
      sendJson(res, 403, { error: 'Cross-origin request refused' });
      return true;
    }
    if (!isJsonContentType(req)) {
      sendJson(res, 415, { error: 'Content-Type must be application/json' });
      return true;
    }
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
      sendJson(res, 200, { ok: true, message: 'Claimed successfully' });
      return true;
    }

    if (subPath === '/api/unclaim' && req.method === 'POST') {
      ctx.deps.registrar.unclaim();
      sendJson(res, 200, { ok: true, message: 'Server unclaimed; it can now be claimed with another Plex account' });
      return true;
    }

    if (subPath === '/api/publish' && req.method === 'POST') {
      await ctx.deps.registrar.republish();
      sendJson(res, 200, { ok: true, message: 'Connection details republished to plex.tv' });
      return true;
    }

    if (subPath === '/api/refresh-cert' && req.method === 'POST') {
      const ok = await ctx.deps.registrar.refreshCertificate(true);
      sendJson(res, ok ? 200 : 500, {
        ok,
        message: ok ? 'plex.direct certificate obtained and reloaded' : 'Certificate request failed; check the logs or the status panel',
      });
      return true;
    }

    if (subPath === '/api/refresh-libraries' && req.method === 'POST') {
      ctx.deps.jellyfin.invalidateCache();
      await ctx.deps.jellyfin.refreshSections(true);
      const sections = ctx.deps.store.getSections();
      sendJson(res, 200, { ok: true, message: `Libraries refreshed: ${sections.length}`, sections });
      return true;
    }

    if (subPath === '/api/settings/playback' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const mode = String(body.assSubtitleMode ?? '').trim().toLowerCase() === 'burn' ? 'burn' : 'sidecar';
      ctx.deps.store.updateState({ assSubtitleMode: mode });
      sendJson(res, 200, {
        ok: true,
        assSubtitleMode: mode,
        message: mode === 'burn' ? 'Switched to server-side ASS burn-in' : 'Switched to external SRT soft subtitles (no burn-in)',
      });
      return true;
    }

    if (subPath === '/api/strm/clear-cache' && req.method === 'POST') {
      clearStrmProbeCache(ctx.deps.config.dataDir);
      sendJson(res, 200, { ok: true, message: 'STRM probe cache cleared', strmProbeCount: 0 });
      return true;
    }

    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (err) {
    const refused =
      err instanceof ClaimRefusedError || err instanceof NotClaimedError || err instanceof PlexTvDisabledError;
    const status = refused ? 409 : 500;
    sendJson(res, status, { error: redactText(err instanceof Error ? err.message : String(err)) });
    return true;
  }
}

/** The admin server's request listener. No request, however malformed, may throw out of it. */
export function createAdminHandler(ctx: AdminContext): RequestListener {
  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = parseRequestUrl(req);
    const pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    const handled = await handleAdminRequest(req, res, pathname, ctx);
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

const ADMIN_MAX_CONNECTIONS = 64;

/** The admin server listens itself, so Node enforces these timeouts; they are tighter than its own. */
export function createAdminServer(ctx: AdminContext, timeouts: http.ServerOptions = {}): http.Server {
  const server = http.createServer(
    { headersTimeout: 30_000, requestTimeout: 60_000, connectionsCheckingInterval: 5_000, ...timeouts },
    createAdminHandler(ctx),
  );
  server.maxConnections = ADMIN_MAX_CONNECTIONS;
  return server;
}
