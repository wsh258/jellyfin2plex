'use strict';

const $ = (id) => document.getElementById(id);
let adminToken = localStorage.getItem('j2p_admin_token') || '';
let pinPollTimer = null;

// Text is only ever set as textContent: titles and names come from clients and media.
function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = String(text ?? '');
  return el;
}

function badge(text, kind) {
  $('claimBadge').className = 'badge ' + kind;
  $('claimBadge').textContent = text;
}

function showMsg(text, kind) {
  $('actionMsg').hidden = false;
  $('actionMsg').className = 'msg ' + kind;
  $('actionMsg').textContent = text;
}

async function call(path, method) {
  const headers = { 'Content-Type': 'application/json' };
  if (adminToken) headers['X-Admin-Token'] = adminToken;
  const res = await fetch(path, { method, headers });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error || 'HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

function pollPin(on) {
  if (on && !pinPollTimer) pinPollTimer = setInterval(loadStatus, 2500);
  if (!on && pinPollTimer) {
    clearInterval(pinPollTimer);
    pinPollTimer = null;
  }
}

function showPin(pin) {
  $('pinBox').hidden = !pin;
  const waiting = !!pin && (pin.status === 'waiting' || pin.status === 'claiming');
  pollPin(waiting);
  if (!pin) return;
  const link = $('pinLink');
  link.hidden = !waiting || !String(pin.authUrl).startsWith('https://');
  if (!link.hidden) link.href = pin.authUrl;
  $('pinBox').className = 'msg ' + (waiting ? '' : pin.status === 'claimed' ? 'ok' : 'err');
  if (waiting) $('pinText').textContent = 'Authorise this server, then wait here. Status: ' + pin.status;
  else if (pin.status === 'claimed') $('pinText').textContent = 'Claimed.';
  else $('pinText').textContent = 'Sign-in ' + pin.status + (pin.error ? ': ' + pin.error : '');
}

function showPairs(id, pairs) {
  $(id).replaceChildren(...pairs.flatMap(([name, value]) => [element('dt', name), element('dd', value || '-')]));
}

function showRows(id, rows, columns, none) {
  const out = rows.map((cells) => {
    const tr = document.createElement('tr');
    tr.replaceChildren(...cells.map((cell) => element('td', cell)));
    return tr;
  });
  if (out.length === 0) {
    const td = element('td', none);
    td.colSpan = columns;
    const tr = document.createElement('tr');
    tr.replaceChildren(td);
    out.push(tr);
  }
  $(id).replaceChildren(...out);
}

function fmtMs(ms) {
  const s = Math.floor((ms || 0) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return Math.floor(s / 3600) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60);
}

function show(d) {
  const plex = d.plex;
  $('tokenBox').hidden = true;
  $('btnUnclaim').hidden = !plex.claimed;
  $('btnOauth').disabled = plex.claimed;
  badge(plex.claimed ? 'Claimed: ' + (plex.ownerUsername || 'OK') : 'Not claimed', plex.claimed ? 'ok' : 'warn');
  const presence = plex.presence;
  showPairs('plexInfo', [
    ['Server name', d.serverName],
    ['Machine ID', plex.machineIdentifier.slice(0, 16) + '...'],
    ['Listening port', d.plexPort + ' (HTTP+HTTPS)'],
    ['LAN IP', (plex.lanAddresses || []).join(', ')],
    ['PubSub online', presence.connected ? 'Connected (' + (presence.host || '') + ')'
      : 'Not connected' + (presence.lastError ? ': ' + presence.lastError : '')],
    ['plex.direct certificate', d.realCertLoaded ? 'Ready (' + (plex.certSubject || '') + ')'
      : plex.lastCsrError || 'Not ready'],
    ['GDM LAN discovery', d.gdmActive ? 'Running (UDP 32414)' : 'Off'],
    ['Published addresses', (plex.publishedUris || []).join(', ')],
    ['Last publish error', plex.lastPublishError],
    ['Shared users\' tokens', String(plex.sharedTokenCount)],
  ]);
  showPairs('jfInfo', [
    ['Server URL', d.jellyfin.url],
    ['Server name', d.jellyfin.serverName],
    ['Version', d.jellyfin.version],
    ['Mapped user', d.jellyfin.userName],
    ['ASS subtitle mode', d.assSubtitleMode === 'burn' ? 'Server burn-in' : 'External SRT (no burn-in)'],
  ]);
  showRows('secBody', (d.sections || []).map((s) =>
    [s.sectionId, s.title, s.type, s.sourceName + (s.isSplit ? ' (auto-split)' : '')]), 4, 'No libraries');
  showRows('sessBody', d.sessions.map((s) =>
    [s.title, s.product + '/' + s.platform, s.mode, s.state, fmtMs(s.positionMs) + ' / ' + fmtMs(s.durationMs)]),
  5, 'No active sessions');
  showPin(plex.pendingPin);
}

async function loadStatus() {
  try {
    show(await call('/api/status', 'GET'));
  } catch (e) {
    if (e.status === 401 || e.status === 429) {
      $('tokenBox').hidden = false;
      badge(e.status === 401 ? 'Admin token required' : 'Try again later', 'warn');
      pollPin(false);
      if (e.status === 401) return;
    }
    showMsg('Failed to load: ' + e.message, 'err');
  }
}

function saveToken() {
  adminToken = $('adminToken').value.trim();
  localStorage.setItem('j2p_admin_token', adminToken);
  loadStatus();
}

async function startPin() {
  try {
    const pin = await call('/api/pin/start', 'POST');
    showPin(pin);
    if (String(pin.authUrl).startsWith('https://')) window.open(pin.authUrl, '_blank', 'noopener');
  } catch (e) {
    showMsg('Could not start the sign-in: ' + e.message, 'err');
  }
}

async function unclaim() {
  if (!confirm('Unclaim this server? Plex clients signed in with the current account will lose access until it is claimed again.')) return;
  try {
    const d = await call('/api/unclaim', 'POST');
    showMsg(d.message, 'ok');
    loadStatus();
  } catch (e) {
    showMsg('Unclaim failed: ' + e.message, 'err');
  }
}

$('adminToken').value = adminToken;
$('btnRefresh').addEventListener('click', loadStatus);
$('btnToken').addEventListener('click', saveToken);
$('btnOauth').addEventListener('click', startPin);
$('btnUnclaim').addEventListener('click', unclaim);

// Sessions change as people play and stop. Not while a token is being asked for.
setInterval(() => {
  if (!document.hidden && $('tokenBox').hidden) loadStatus();
}, 5000);

loadStatus();
