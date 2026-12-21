/**
 * Huya live stream provider ported from xiaoyaocz/dart_simple_live (huya_site.dart).
 * Zero runtime dependencies: includes minimal pure-TS Tars/WUP v3 encoder for getCdnTokenInfoEx.
 */
import crypto from 'node:crypto';
import { normalizeHttpUrl } from '../ids.js';
import type { LiveRoomDetail, LiveRoomSummary, LiveStreamCandidate } from '../types.js';

export const HUYA_HYSDK_UA =
  'HYSDK(Windows, 30000002)_APP(pc_exe&7060000&official)_SDK(trans&2.32.3.5646)';
const HUYA_MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36 Edg/117.0.0.0';
const HUYA_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

function writeHead(parts: Buffer[], tag: number, type: number): void {
  if (tag < 15) {
    parts.push(Buffer.from([(tag << 4) | type]));
  } else {
    parts.push(Buffer.from([0xf0 | type, tag]));
  }
}

function writeInt(parts: Buffer[], tag: number, val: number): void {
  if (val === 0) {
    writeHead(parts, tag, 12);
    return;
  }
  if (val >= -128 && val <= 127) {
    writeHead(parts, tag, 0);
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(val, 0);
    parts.push(b);
    return;
  }
  if (val >= -32768 && val <= 32767) {
    writeHead(parts, tag, 1);
    const b = Buffer.allocUnsafe(2);
    b.writeInt16BE(val, 0);
    parts.push(b);
    return;
  }
  writeHead(parts, tag, 2);
  const b = Buffer.allocUnsafe(4);
  b.writeInt32BE(val, 0);
  parts.push(b);
}

function writeString(parts: Buffer[], tag: number, str: string): void {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= 255) {
    writeHead(parts, tag, 6);
    parts.push(Buffer.from([buf.length]), buf);
  } else {
    writeHead(parts, tag, 7);
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(buf.length, 0);
    parts.push(len, buf);
  }
}

function writeBytes(parts: Buffer[], tag: number, buf: Buffer): void {
  writeHead(parts, tag, 13);
  parts.push(Buffer.from([0])); // simple list element type: byte (tag 0, type 0)
  writeInt(parts, 0, buf.length);
  parts.push(buf);
}

function writeStruct(parts: Buffer[], tag: number, innerBuf: Buffer): void {
  writeHead(parts, tag, 10);
  parts.push(innerBuf);
  writeHead(parts, 0, 11);
}

function writeMap(parts: Buffer[], tag: number, entries: Array<[string, Buffer]>): void {
  writeHead(parts, tag, 8);
  writeInt(parts, 0, entries.length);
  for (const [k, vBuf] of entries) {
    writeString(parts, 0, k);
    writeBytes(parts, 1, vBuf);
  }
}

export function encodeHuyaCdnTokenExReq(streamName: string): Buffer {
  const uidParts: Buffer[] = [];
  writeInt(uidParts, 0, 0);
  writeString(uidParts, 1, '');
  writeString(uidParts, 2, '');
  writeString(uidParts, 3, 'pc_exe&7060000&official');
  writeString(uidParts, 4, '');
  writeInt(uidParts, 5, 0);
  writeString(uidParts, 6, '');
  writeString(uidParts, 7, '');

  const reqParts: Buffer[] = [];
  writeString(reqParts, 0, '');
  writeString(reqParts, 1, streamName);
  writeInt(reqParts, 2, 0);
  writeStruct(reqParts, 3, Buffer.concat(uidParts));
  writeInt(reqParts, 4, 66);

  const wrapReq: Buffer[] = [];
  writeStruct(wrapReq, 0, Buffer.concat(reqParts));
  const sBufferParts: Buffer[] = [];
  writeMap(sBufferParts, 0, [['tReq', Buffer.concat(wrapReq)]]);

  const pkt: Buffer[] = [];
  writeInt(pkt, 1, 3); // TUP v3
  writeInt(pkt, 2, 0);
  writeInt(pkt, 3, 0);
  writeInt(pkt, 4, 1);
  writeString(pkt, 5, 'liveui');
  writeString(pkt, 6, 'getCdnTokenInfoEx');
  writeBytes(pkt, 7, Buffer.concat(sBufferParts));
  writeInt(pkt, 8, 0);
  writeMap(pkt, 9, []);
  writeMap(pkt, 10, []);

  const body = Buffer.concat(pkt);
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(4 + body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export function rotl64(uid: number): string {
  const b = BigInt(uid);
  const low = b & 0xffffffffn;
  const rotLow = ((low << 8n) | (low >> 24n)) & 0xffffffffn;
  return ((b & ~0xffffffffn) | rotLow).toString();
}

export function buildHuyaAntiCode(
  streamName: string,
  presenterUid: number,
  antiCode: string,
  nowMs = Date.now(),
): string {
  const params = new URLSearchParams(antiCode);
  const fmEncoded = params.get('fm');
  if (!fmEncoded) return antiCode;

  const ctype = params.get('ctype') || 'huya_pc_exe';
  const platformId = Number.parseInt(params.get('t') || '0', 10) || 0;
  const isWap = platformId === 103;
  const seqId = presenterUid + nowMs;
  const secretHash = crypto.createHash('md5').update(`${seqId}|${ctype}|${platformId}`).digest('hex');

  const convertUid = rotl64(presenterUid);
  const calcUid = isWap ? String(presenterUid) : convertUid;
  const fmDecoded = decodeURIComponent(fmEncoded);
  const secretPrefix = Buffer.from(fmDecoded, 'base64').toString('utf8').split('_')[0];
  const wsTime = params.get('wsTime') || '';
  const wsSecret = crypto
    .createHash('md5')
    .update(`${secretPrefix}_${calcUid}_${streamName}_${secretHash}_${wsTime}`)
    .digest('hex');

  const qs = new URLSearchParams({
    wsSecret,
    wsTime,
    seqid: String(seqId),
    ctype,
    ver: '1',
    fs: params.get('fs') || '',
    fm: fmEncoded,
    t: String(platformId),
  });
  if (isWap) {
    const ct = Math.floor((Number.parseInt(wsTime, 16) + Math.random()) * 1000);
    const uuid = Math.floor(((ct % 1e10) + Math.random()) * 1e3 % 0xffffffff);
    qs.set('uid', String(presenterUid));
    qs.set('uuid', String(uuid));
  } else {
    qs.set('u', convertUid);
  }
  return qs.toString();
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

function normalizeCover(raw?: string): string {
  const url = normalizeHttpUrl(raw);
  if (!url) return '';
  return url;
}

export async function getHuyaRecommend(page = 1, limit = 20, gameId?: string): Promise<LiveRoomSummary[]> {
  const qs = new URLSearchParams({
    m: 'LiveList',
    do: 'getLiveListByPage',
    tagAll: '0',
    page: String(Math.max(1, page)),
  });
  if (gameId) qs.set('gameId', gameId);
  const res = await fetchWithTimeout(`https://www.huya.com/cache.php?${qs.toString()}`, {
    headers: { 'User-Agent': HUYA_DESKTOP_UA },
  });
  if (!res.ok) throw new Error(`Huya list HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: { datas?: Array<Record<string, unknown>> };
  };
  const out: LiveRoomSummary[] = [];
  for (const it of json.data?.datas ?? []) {
    const roomId = String(it.profileRoom ?? '').trim();
    if (!roomId) continue;
    const title = String(it.introduction || it.roomName || roomId).trim();
    out.push({
      platform: 'huya',
      roomId,
      title,
      userName: String(it.nick ?? ''),
      cover: normalizeCover(String(it.screenshot ?? '')),
      online: Number.parseInt(String(it.totalCount ?? '0'), 10) || 0,
      areaName: it.gameFullName ? String(it.gameFullName) : undefined,
      status: true,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function searchHuyaRooms(keyword: string, limit = 20): Promise<LiveRoomSummary[]> {
  const qs = new URLSearchParams({
    m: 'Search',
    do: 'getSearchContent',
    q: keyword,
    uid: '0',
    v: '4',
    typ: '-5',
    livestate: '0',
    rows: String(Math.min(Math.max(limit, 1), 30)),
    start: '0',
  });
  const res = await fetchWithTimeout(`https://search.cdn.huya.com/?${qs.toString()}`, {
    headers: { 'User-Agent': HUYA_DESKTOP_UA },
  });
  if (!res.ok) return [];
  const json = (await res.json()) as {
    response?: { '3'?: { docs?: Array<Record<string, unknown>> } };
  };
  const docs = json.response?.['3']?.docs ?? [];
  return docs
    .map((it): LiveRoomSummary | null => {
      const roomId = String(it.room_id ?? '').trim();
      if (!roomId) return null;
      return {
        platform: 'huya',
        roomId,
        title: String(it.game_introduction || it.game_roomName || roomId).trim(),
        userName: String(it.game_nick ?? ''),
        cover: normalizeCover(String(it.game_screenshot ?? '')),
        online: Number.parseInt(String(it.game_total_count ?? '0'), 10) || 0,
        areaName: it.gameName ? String(it.gameName) : undefined,
        status: Boolean(it.gameLiveOn ?? true),
      };
    })
    .filter((x): x is LiveRoomSummary => Boolean(x))
    .slice(0, limit);
}

interface HuyaRawStream {
  sFlvUrl?: string;
  sStreamName?: string;
  sCdnType?: string;
  sFlvAntiCode?: string;
}

async function fetchHuyaRoomRaw(roomId: string): Promise<{
  detail: LiveRoomDetail;
  topSid: number;
  lines: HuyaRawStream[];
}> {
  const res = await fetchWithTimeout(`https://m.huya.com/${encodeURIComponent(roomId)}`, {
    headers: { 'User-Agent': HUYA_MOBILE_UA },
  });
  if (!res.ok) throw new Error(`Huya room HTTP ${res.status}`);
  const html = await res.text();
  const match = html.match(/window\.HNF_GLOBAL_INIT\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
  if (!match) throw new Error(`Huya room ${roomId} metadata not found`);

  const cleaned = match[1].replace(/function\s*\([^)]*\)\s*\{[\s\S]*?\}/g, '""');
  const obj = JSON.parse(cleaned) as {
    roomInfo?: {
      eLiveStatus?: number;
      tLiveInfo?: {
        lProfileRoom?: number | string;
        sIntroduction?: string;
        sRoomName?: string;
        sScreenshot?: string;
        lTotalCount?: number;
        sGameFullName?: string;
        tLiveStreamInfo?: {
          vStreamInfo?: { value?: HuyaRawStream[] };
        };
      };
      tProfileInfo?: {
        sNick?: string;
        sAvatar180?: string;
      };
    };
  };

  const tLive = obj.roomInfo?.tLiveInfo;
  const tProf = obj.roomInfo?.tProfileInfo;
  const topSid = Number.parseInt(html.match(/lChannelId":([0-9]+)/)?.[1] ?? '0', 10) || 0;
  const lines = (tLive?.tLiveStreamInfo?.vStreamInfo?.value ?? []).filter(
    (s) => Boolean(s.sFlvUrl && s.sStreamName),
  );
  const title = String(tLive?.sIntroduction || tLive?.sRoomName || roomId).trim();

  const detail: LiveRoomDetail = {
    platform: 'huya',
    roomId: String(tLive?.lProfileRoom ?? roomId),
    title,
    userName: String(tProf?.sNick ?? roomId),
    cover: normalizeCover(String(tLive?.sScreenshot ?? '')),
    avatar: normalizeHttpUrl(String(tProf?.sAvatar180 ?? '')),
    online: Number(tLive?.lTotalCount ?? 0) || 0,
    areaName: tLive?.sGameFullName ? String(tLive.sGameFullName) : undefined,
    status: obj.roomInfo?.eLiveStatus === 2,
    introduction: tLive?.sIntroduction ? String(tLive.sIntroduction) : undefined,
    url: `https://www.huya.com/${roomId}`,
  };
  return { detail, topSid, lines };
}

async function getHuyaCdnToken(streamName: string): Promise<string> {
  const res = await fetchWithTimeout('http://wup.huya.com', {
    method: 'POST',
    headers: {
      Origin: 'https://m.huya.com/',
      Referer: 'https://m.huya.com/',
      'User-Agent': HUYA_HYSDK_UA,
    },
    body: encodeHuyaCdnTokenExReq(streamName) as unknown as BodyInit,
  });
  if (!res.ok) throw new Error(`Huya WUP HTTP ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  const rawStr = raw.toString('latin1');
  const match = rawStr.match(/wsSecret=[^&\x00-\x1f]+(?:&[^\x00-\x1f]+)*/);
  if (!match) throw new Error('Huya WUP token missing in response');
  return match[0];
}

export async function getHuyaRoomDetail(roomId: string): Promise<LiveRoomDetail> {
  const { detail } = await fetchHuyaRoomRaw(roomId);
  return detail;
}

export async function getHuyaRoomAndStreams(
  roomId: string,
): Promise<{ detail: LiveRoomDetail; streams: LiveStreamCandidate[] }> {
  const { detail, topSid, lines } = await fetchHuyaRoomRaw(roomId);
  if (!detail.status || lines.length === 0) {
    return { detail, streams: [] };
  }

  const streams: LiveStreamCandidate[] = [];
  for (const line of lines.slice(0, 3)) {
    if (!line.sFlvUrl || !line.sStreamName) continue;
    try {
      const token = await getHuyaCdnToken(line.sStreamName);
      const anti = buildHuyaAntiCode(line.sStreamName, topSid, token);
      streams.push({
        url: `${line.sFlvUrl}/${line.sStreamName}.flv?${anti}&codec=264`,
        headers: { 'User-Agent': HUYA_HYSDK_UA },
        format: 'flv',
        quality: line.sCdnType ? `原画 (${line.sCdnType})` : '原画',
      });
    } catch {
      if (line.sFlvAntiCode) {
        const anti = buildHuyaAntiCode(line.sStreamName, topSid, line.sFlvAntiCode);
        streams.push({
          url: `${line.sFlvUrl}/${line.sStreamName}.flv?${anti}&codec=264`,
          headers: { 'User-Agent': HUYA_HYSDK_UA },
          format: 'flv',
          quality: line.sCdnType || '原画',
        });
      }
    }
  }
  return { detail, streams };
}
