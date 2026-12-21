/**
 * Douyu live stream provider ported from xiaoyaocz/dart_simple_live (douyu_site.dart).
 * Executes Douyu's ub98484234 signing function inside Node's built-in vm sandbox with a native crypto MD5 shim.
 */
import crypto from 'node:crypto';
import vm from 'node:vm';
import { normalizeHttpUrl } from '../ids.js';
import type { LiveRoomDetail, LiveRoomSummary, LiveStreamCandidate } from '../types.js';

const DOUYU_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

function randomHex(len: number): string {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function unescapeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseHotNum(raw: unknown): number {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  const n = Number.parseFloat(s.replace(/万/g, ''));
  if (!Number.isFinite(n)) return 0;
  return s.includes('万') ? Math.round(n * 10000) : Math.round(n);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function getDouyuRecommend(page = 1, limit = 20): Promise<LiveRoomSummary[]> {
  const res = await fetchWithTimeout(`https://www.douyu.com/japi/weblist/apinc/allpage/6/${Math.max(1, page)}`, {
    headers: { 'User-Agent': DOUYU_UA },
  });
  if (!res.ok) throw new Error(`Douyu list HTTP ${res.status}`);
  const json = (await res.json()) as { data?: { rl?: Array<Record<string, unknown>> } };
  const out: LiveRoomSummary[] = [];
  for (const it of json.data?.rl ?? []) {
    if (it.type !== 1) continue;
    const roomId = String(it.rid ?? '').trim();
    if (!roomId) continue;
    out.push({
      platform: 'douyu',
      roomId,
      title: String(it.rn ?? roomId).trim(),
      userName: String(it.nn ?? ''),
      cover: normalizeHttpUrl(String(it.rs16 ?? '')),
      online: Number(it.ol ?? 0) || 0,
      areaName: it.c2name ? String(it.c2name) : undefined,
      status: true,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function getDouyuCategory(cate2Id: string, page = 1, limit = 20): Promise<LiveRoomSummary[]> {
  const res = await fetchWithTimeout(
    `https://www.douyu.com/gapi/rkc/directory/mixList/2_${encodeURIComponent(cate2Id)}/${Math.max(1, page)}`,
    { headers: { 'User-Agent': DOUYU_UA } },
  );
  if (!res.ok) throw new Error(`Douyu category HTTP ${res.status}`);
  const json = (await res.json()) as { data?: { rl?: Array<Record<string, unknown>> } };
  const out: LiveRoomSummary[] = [];
  for (const it of json.data?.rl ?? []) {
    if (it.type !== 1) continue;
    const roomId = String(it.rid ?? '').trim();
    if (!roomId) continue;
    out.push({
      platform: 'douyu',
      roomId,
      title: String(it.rn ?? roomId).trim(),
      userName: String(it.nn ?? ''),
      cover: normalizeHttpUrl(String(it.rs16 ?? '')),
      online: Number(it.ol ?? 0) || 0,
      areaName: it.c2name ? String(it.c2name) : undefined,
      status: true,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function searchDouyuRooms(keyword: string, limit = 20): Promise<LiveRoomSummary[]> {
  const did = randomHex(32);
  const qs = new URLSearchParams({
    kw: keyword,
    page: '1',
    pageSize: String(Math.min(Math.max(limit, 1), 20)),
  });
  const res = await fetchWithTimeout(`https://www.douyu.com/japi/search/api/searchShow?${qs.toString()}`, {
    headers: {
      'User-Agent': DOUYU_UA,
      Referer: 'https://www.douyu.com/search/',
      Cookie: `dy_did=${did};acf_did=${did}`,
    },
  });
  if (!res.ok) return [];
  const json = (await res.json()) as {
    error?: number;
    data?: { relateShow?: Array<Record<string, unknown>> };
  };
  if (json.error !== 0) return [];
  return (json.data?.relateShow ?? [])
    .map((it): LiveRoomSummary | null => {
      const roomId = String(it.rid ?? '').trim();
      if (!roomId) return null;
      return {
        platform: 'douyu',
        roomId,
        title: String(it.roomName ?? roomId).trim(),
        userName: String(it.nickName ?? ''),
        cover: normalizeHttpUrl(String(it.roomSrc ?? '')),
        online: parseHotNum(it.hot),
        areaName: it.cateName ? String(it.cateName) : undefined,
        status: it.isLive === 1 || it.isLive === true,
      };
    })
    .filter((x): x is LiveRoomSummary => Boolean(x))
    .slice(0, limit);
}

export async function getDouyuRoomDetail(roomId: string): Promise<LiveRoomDetail> {
  const res = await fetchWithTimeout(`https://www.douyu.com/betard/${encodeURIComponent(roomId)}`, {
    headers: {
      'User-Agent': DOUYU_UA,
      Referer: `https://www.douyu.com/${roomId}`,
    },
  });
  if (!res.ok) throw new Error(`Douyu room HTTP ${res.status}`);
  const json = (await res.json()) as { room?: Record<string, unknown> };
  const room = json.room;
  if (!room) throw new Error(`Douyu room ${roomId} not found`);

  const bizAll = (room.room_biz_all as Record<string, unknown> | undefined) ?? {};
  const isLive = room.show_status === 1 && room.videoLoop !== 1;
  return {
    platform: 'douyu',
    roomId: String(room.room_id ?? roomId),
    title: String(room.room_name ?? roomId).trim(),
    userName: String(room.owner_name ?? roomId),
    cover: normalizeHttpUrl(String(room.room_pic ?? '')),
    avatar: normalizeHttpUrl(String(room.owner_avatar ?? '')),
    online: Number.parseInt(String(bizAll.hot ?? '0'), 10) || 0,
    areaName: room.cate_name ? String(room.cate_name) : undefined,
    introduction: room.show_details ? String(room.show_details) : undefined,
    status: isLive,
    url: `https://www.douyu.com/${roomId}`,
  };
}

function runDouyuSign(jsCode: string, rid: string): string {
  const sandbox = {
    CryptoJS: {
      MD5: (s: unknown) => ({
        toString: () => crypto.createHash('md5').update(String(s)).digest('hex'),
      }),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(jsCode, sandbox, { timeout: 1000 });
  const did = '10000000000000000000000000001501';
  const tt = Math.floor(Date.now() / 1000);
  const signed = vm.runInContext(`ub98484234("${rid}","${did}",${tt})`, sandbox, { timeout: 1000 });
  return String(signed);
}

export async function getDouyuRoomAndStreams(
  roomId: string,
): Promise<{ detail: LiveRoomDetail; streams: LiveStreamCandidate[] }> {
  const detail = await getDouyuRoomDetail(roomId);
  if (!detail.status) {
    return { detail, streams: [] };
  }
  const realRid = detail.roomId;
  const encRes = await fetchWithTimeout(`https://www.douyu.com/swf_api/homeH5Enc?rids=${encodeURIComponent(realRid)}`, {
    headers: {
      'User-Agent': DOUYU_UA,
      Referer: `https://www.douyu.com/${realRid}`,
    },
  });
  if (!encRes.ok) throw new Error(`Douyu homeH5Enc HTTP ${encRes.status}`);
  const encJson = (await encRes.json()) as { data?: Record<string, string> };
  const jsCode = encJson.data?.[`room${realRid}`];
  if (!jsCode) throw new Error('Douyu sign script unavailable');

  const signedArgs = runDouyuSign(jsCode, realRid);
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': DOUYU_UA,
    Referer: `https://www.douyu.com/${realRid}`,
  };

  const probeRes = await fetchWithTimeout(`https://www.douyu.com/lapi/live/getH5Play/${encodeURIComponent(realRid)}`, {
    method: 'POST',
    headers,
    body: `${signedArgs}&cdn=&rate=-1&ver=Douyu_223061205&iar=1&ive=1&hevc=0&fa=0`,
  });
  if (!probeRes.ok) throw new Error(`Douyu getH5Play HTTP ${probeRes.status}`);
  const probe = (await probeRes.json()) as {
    error?: number;
    data?: {
      rtmp_url?: string;
      rtmp_live?: string;
      cdnsWithName?: Array<{ cdn?: string }>;
      multirates?: Array<{ rate?: number; name?: string }>;
    };
  };
  if (probe.error !== 0 || !probe.data) {
    return { detail, streams: [] };
  }

  const streams: LiveStreamCandidate[] = [];
  if (probe.data.rtmp_url && probe.data.rtmp_live) {
    streams.push({
      url: `${probe.data.rtmp_url}/${unescapeHtmlEntities(probe.data.rtmp_live)}`,
      headers: { 'User-Agent': DOUYU_UA, Referer: `https://www.douyu.com/${realRid}` },
      format: 'flv',
      quality: '默认画质',
    });
  }

  const cdns = (probe.data.cdnsWithName ?? [])
    .map((c) => String(c.cdn ?? '').trim())
    .filter(Boolean)
    .sort((a, b) => (a.startsWith('scdn') ? 1 : 0) - (b.startsWith('scdn') ? 1 : 0));

  const rates = probe.data.multirates ?? [];
  const preferredRate = rates.find((r) => r.rate === 0)?.rate ?? rates[0]?.rate;

  if (preferredRate !== undefined && cdns.length > 0) {
    for (const cdn of cdns.slice(0, 2)) {
      try {
        const r = await fetchWithTimeout(
          `https://www.douyu.com/lapi/live/getH5Play/${encodeURIComponent(realRid)}`,
          {
            method: 'POST',
            headers,
            body: `${signedArgs}&cdn=${encodeURIComponent(cdn)}&rate=${preferredRate}`,
          },
        );
        if (!r.ok) continue;
        const j = (await r.json()) as { data?: { rtmp_url?: string; rtmp_live?: string } };
        if (j.data?.rtmp_url && j.data?.rtmp_live) {
          const url = `${j.data.rtmp_url}/${unescapeHtmlEntities(j.data.rtmp_live)}`;
          if (!streams.some((s) => s.url === url)) {
            streams.unshift({
              url,
              headers: { 'User-Agent': DOUYU_UA, Referer: `https://www.douyu.com/${realRid}` },
              format: 'flv',
              quality: `最高画质 (${cdn})`,
            });
          }
        }
      } catch {
        // try next CDN
      }
    }
  }

  return { detail, streams };
}
