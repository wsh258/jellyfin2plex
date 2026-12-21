/**
 * Douyin live stream provider ported from xiaoyaocz/dart_simple_live (douyin_site.dart).
 */
import { normalizeHttpUrl } from '../ids.js';
import type { LiveRoomDetail, LiveRoomSummary, LiveStreamCandidate } from '../types.js';
import { generateDouyinABogus } from './douyinAbogus.js';

export const DOUYIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.5845.97 Safari/537.36 Core/1.116.567.400 QQBrowser/19.7.6764.400';

export const DOUYIN_DEFAULT_COOKIE =
  'ttwid=1%7CB1qls3GdnZhUov9o2NxOMxxYS2ff6OSvEWbv0ytbES4%7C1680522049%7C280d802d6d478e3e78d0c807f7c487e7ffec0ae4e5fdd6a0fe74c3c6af149511';

function buildHeaders(referer: string, cookie?: string): Record<string, string> {
  return {
    Referer: referer,
    'User-Agent': DOUYIN_UA,
    Cookie: cookie && cookie.trim() ? cookie.trim() : DOUYIN_DEFAULT_COOKIE,
  };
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

function signDouyinUrl(baseUrl: string, params: Record<string, string>): string {
  const qs = new URLSearchParams(params).toString();
  const ab = generateDouyinABogus(qs, DOUYIN_UA);
  return `${baseUrl}?${qs}&a_bogus=${encodeURIComponent(ab)}`;
}

function extractStreamsFromStreamUrl(streamUrlObj: Record<string, unknown> | undefined): LiveStreamCandidate[] {
  if (!streamUrlObj) return [];
  const candidates: LiveStreamCandidate[] = [];

  try {
    const liveCore = streamUrlObj.live_core_sdk_data as Record<string, unknown> | undefined;
    const pullData = liveCore?.pull_data as Record<string, unknown> | undefined;
    const options = pullData?.options as Record<string, unknown> | undefined;
    const qualities = Array.isArray(options?.qualities) ? (options.qualities as Array<Record<string, unknown>>) : [];
    const streamDataRaw = String(pullData?.stream_data ?? '');

    if (streamDataRaw.startsWith('{') && qualities.length > 0) {
      const parsed = JSON.parse(streamDataRaw) as { data?: Record<string, { main?: { flv?: string; hls?: string } }> };
      const qMap = parsed.data ?? {};
      const sortedQ = [...qualities].sort((a, b) => Number(b.level ?? 0) - Number(a.level ?? 0));
      for (const q of sortedQ) {
        const sdkKey = String(q.sdk_key ?? '');
        const name = String(q.name ?? sdkKey);
        const main = qMap[sdkKey]?.main;
        if (main?.flv) {
          candidates.push({
            url: main.flv,
            headers: { 'User-Agent': DOUYIN_UA },
            format: 'flv',
            quality: name,
          });
        }
        if (main?.hls) {
          candidates.push({
            url: main.hls,
            headers: { 'User-Agent': DOUYIN_UA },
            format: 'hls',
            quality: name,
          });
        }
      }
    }
  } catch {
    // fallback to pull url maps below
  }

  const hlsMap = (streamUrlObj.hls_pull_url_map as Record<string, string> | undefined) ?? {};
  const flvMap = (streamUrlObj.flv_pull_url as Record<string, string> | undefined) ?? {};
  const order = ['FULL_HD1', 'ORIGIN', 'HD1', 'SD1', 'SD2'];

  const appendMap = (map: Record<string, string>, format: 'hls' | 'flv') => {
    const keys = [
      ...order.filter((k) => Boolean(map[k])),
      ...Object.keys(map).filter((k) => !order.includes(k)),
    ];
    for (const k of keys) {
      const u = map[k];
      if (u && !candidates.some((c) => c.url === u)) {
        candidates.push({
          url: u,
          headers: { 'User-Agent': DOUYIN_UA },
          format,
          quality: k,
        });
      }
    }
  };
  appendMap(flvMap, 'flv');
  appendMap(hlsMap, 'hls');

  return candidates;
}

export async function getDouyinRecommend(
  page = 1,
  limit = 15,
  cookie?: string,
  partition = '720',
  partitionType = '1',
): Promise<LiveRoomSummary[]> {
  const count = Math.min(Math.max(limit, 1), 30);
  const url = signDouyinUrl('https://live.douyin.com/webcast/web/partition/detail/room/v2/', {
    aid: '6383',
    app_name: 'douyin_web',
    live_id: '1',
    device_platform: 'web',
    language: 'zh-CN',
    enter_from: 'link_share',
    cookie_enabled: 'true',
    screen_width: '1980',
    screen_height: '1080',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Edge',
    browser_version: '125.0.0.0',
    browser_online: 'true',
    count: String(count),
    offset: String(Math.max(0, page - 1) * count),
    partition,
    partition_type: partitionType,
    req_from: '2',
  });
  const res = await fetchWithTimeout(url, { headers: buildHeaders('https://live.douyin.com', cookie) });
  if (!res.ok) throw new Error(`Douyin list HTTP ${res.status}`);
  const json = (await res.json()) as { data?: { data?: Array<Record<string, unknown>> } };
  const out: LiveRoomSummary[] = [];
  for (const it of json.data?.data ?? []) {
    const webRid = String(it.web_rid ?? '').trim();
    const room = (it.room as Record<string, unknown> | undefined) ?? {};
    const owner = (room.owner as Record<string, unknown> | undefined) ?? {};
    const cover = (room.cover as { url_list?: string[] } | undefined)?.url_list?.[0] ?? '';
    const stats = (room.room_view_stats as { display_value?: number | string } | undefined) ?? {};
    if (!webRid) continue;
    out.push({
      platform: 'douyin',
      roomId: webRid,
      title: String(room.title ?? webRid).trim(),
      userName: String(owner.nickname ?? ''),
      cover: normalizeHttpUrl(cover),
      online: Number.parseInt(String(stats.display_value ?? '0'), 10) || 0,
      status: true,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function getDouyinRoomDetailAndStreams(
  roomId: string,
  cookie?: string,
): Promise<{ detail: LiveRoomDetail; streams: LiveStreamCandidate[] }> {
  const isWebRid = roomId.length <= 16;

  if (!isWebRid) {
    const qs = new URLSearchParams({
      type_id: '0',
      live_id: '1',
      room_id: roomId,
      sec_user_id: '',
      version_code: '99.99.99',
      app_id: '6383',
    });
    const res = await fetchWithTimeout(`https://webcast.amemv.com/webcast/room/reflow/info/?${qs.toString()}`, {
      headers: buildHeaders('https://live.douyin.com', cookie),
    });
    if (!res.ok) throw new Error(`Douyin reflow HTTP ${res.status}`);
    const json = (await res.json()) as { data?: { room?: Record<string, unknown> } };
    const room = json.data?.room;
    if (!room) throw new Error(`Douyin room ${roomId} not found`);
    const owner = (room.owner as Record<string, unknown> | undefined) ?? {};
    const webRid = String(owner.web_rid ?? roomId);
    const status = Number(room.status ?? 0) === 2;
    const detail: LiveRoomDetail = {
      platform: 'douyin',
      roomId: webRid,
      title: String(room.title ?? webRid).trim(),
      userName: String(owner.nickname ?? webRid),
      cover: status ? normalizeHttpUrl((room.cover as { url_list?: string[] } | undefined)?.url_list?.[0]) : '',
      avatar: normalizeHttpUrl((owner.avatar_thumb as { url_list?: string[] } | undefined)?.url_list?.[0]),
      online: status
        ? Number.parseInt(String((room.room_view_stats as { display_value?: unknown } | undefined)?.display_value ?? '0'), 10) || 0
        : 0,
      introduction: owner.signature ? String(owner.signature) : undefined,
      status,
      url: `https://live.douyin.com/${webRid}`,
    };
    const streams = status
      ? extractStreamsFromStreamUrl(room.stream_url as Record<string, unknown> | undefined)
      : [];
    return { detail, streams };
  }

  const url = signDouyinUrl('https://live.douyin.com/webcast/room/web/enter/', {
    aid: '6383',
    app_name: 'douyin_web',
    live_id: '1',
    device_platform: 'web',
    language: 'zh-CN',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Chrome',
    browser_version: '125.0.0.0',
    web_rid: roomId,
    msToken: '',
  });
  const res = await fetchWithTimeout(url, {
    headers: buildHeaders(`https://live.douyin.com/${roomId}`, cookie),
  });
  if (!res.ok) throw new Error(`Douyin enter HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: {
      data?: Array<Record<string, unknown>>;
      user?: Record<string, unknown>;
    };
  };
  const room = json.data?.data?.[0];
  if (!room) throw new Error(`Douyin room ${roomId} not found`);
  const user = json.data?.user ?? {};
  const owner = (room.owner as Record<string, unknown> | undefined) ?? user;
  const status = Number(room.status ?? 0) === 2;
  const detail: LiveRoomDetail = {
    platform: 'douyin',
    roomId,
    title: String(room.title ?? roomId).trim(),
    userName: String((status ? owner.nickname : user.nickname) ?? roomId),
    cover: status ? normalizeHttpUrl((room.cover as { url_list?: string[] } | undefined)?.url_list?.[0]) : '',
    avatar: normalizeHttpUrl(
      ((status ? owner.avatar_thumb : user.avatar_thumb) as { url_list?: string[] } | undefined)?.url_list?.[0],
    ),
    online: status
      ? Number.parseInt(String((room.room_view_stats as { display_value?: unknown } | undefined)?.display_value ?? '0'), 10) || 0
      : 0,
    introduction: owner.signature ? String(owner.signature) : undefined,
    status,
    url: `https://live.douyin.com/${roomId}`,
  };
  const streams = status
    ? extractStreamsFromStreamUrl(room.stream_url as Record<string, unknown> | undefined)
    : [];
  return { detail, streams };
}

export async function searchDouyinRooms(keyword: string, limit = 10, cookie?: string): Promise<LiveRoomSummary[]> {
  try {
    const qs = new URLSearchParams({
      device_platform: 'webapp',
      aid: '6383',
      channel: 'channel_pc_web',
      search_channel: 'aweme_live',
      keyword,
      search_source: 'switch_tab',
      query_correct_type: '1',
      is_filter_search: '0',
      from_group_id: '',
      offset: '0',
      count: String(Math.min(Math.max(limit, 1), 10)),
      pc_client_type: '1',
      version_code: '170400',
      version_name: '17.4.0',
      cookie_enabled: 'true',
      screen_width: '1980',
      screen_height: '1080',
      browser_language: 'zh-CN',
      browser_platform: 'Win32',
      browser_name: 'Edge',
      browser_version: '125.0.0.0',
      browser_online: 'true',
      engine_name: 'Blink',
      engine_version: '125.0.0.0',
      os_name: 'Windows',
      os_version: '10',
      cpu_core_num: '12',
      device_memory: '8',
      platform: 'PC',
      downlink: '10',
      effective_type: '4g',
      round_trip_time: '100',
      webid: '7382872326016435738',
    });
    const res = await fetchWithTimeout(`https://www.douyin.com/aweme/v1/web/live/search/?${qs.toString()}`, {
      headers: {
        ...buildHeaders(`https://www.douyin.com/search/${encodeURIComponent(keyword)}?type=live`, cookie),
        Accept: 'application/json, text/plain, */*',
      },
    });
    if (!res.ok) return [];
    const text = await res.text();
    if (!text || text === 'blocked' || !text.trim().startsWith('{')) return [];
    const json = JSON.parse(text) as { data?: Array<{ lives?: { rawdata?: string } }> };
    const out: LiveRoomSummary[] = [];
    for (const row of json.data ?? []) {
      const raw = row.lives?.rawdata;
      if (!raw) continue;
      const d = JSON.parse(raw) as Record<string, unknown>;
      const owner = (d.owner as Record<string, unknown> | undefined) ?? {};
      const stats = (d.stats as Record<string, unknown> | undefined) ?? {};
      const webRid = String(owner.web_rid ?? '').trim();
      if (!webRid) continue;
      out.push({
        platform: 'douyin',
        roomId: webRid,
        title: String(d.title ?? webRid).trim(),
        userName: String(owner.nickname ?? ''),
        cover: normalizeHttpUrl((d.cover as { url_list?: string[] } | undefined)?.url_list?.[0]),
        online: Number.parseInt(String(stats.total_user ?? '0'), 10) || 0,
        status: true,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}
