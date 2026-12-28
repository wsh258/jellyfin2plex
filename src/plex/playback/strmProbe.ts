import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { JellyfinItem, JellyfinMediaSource, JellyfinMediaStream } from '../../jellyfin/types.js';
import { createLogger } from '../../logger.js';
import { ensurePrivateDir, writePrivateFile } from '../../secureFile.js';
import { sanitizeMediaOutput } from './mediaOutput.js';

const execFileAsync = promisify(execFile);
const log = createLogger('strm-probe');

const PROBE_CACHE_MAX = 2000;
const PROBE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DIRECT_URL_CACHE_MAX = 500;
const DIRECT_URL_TTL_MS = 5 * 60 * 1000; // 5 minutes
const PROBE_TIMEOUT_MS = 18_000;
const PROBE_CONCURRENCY = 4;
const MAX_REDIRECTS = 5;
// What may be shown to a host which the .strm URL did not name; anything else could be a credential.
const CROSS_ORIGIN_HEADERS = new Set(['user-agent', 'referer', 'accept', 'accept-language']);
/** ffmpeg and ffprobe may only use what remote HTTP(S) input needs (through http_proxy too), so never local files. */
export const INPUT_PROTOCOLS = 'http,https,httpproxy,tls,tcp,crypto,data';

export interface StrmProbeEntry {
  container: string;
  durationMs: number;
  size: number;
  bitrate: number;
  streams: JellyfinMediaStream[];
  probedAt: number;
}

interface ProbeCacheState {
  dataDir: string;
  filePath: string;
  entries: Map<string, StrmProbeEntry>;
}

let probeCache: ProbeCacheState | null = null;
const inFlightProbes = new Map<string, Promise<StrmProbeEntry | null>>();
const directUrlCache = new Map<string, { url: string; crossOrigin: boolean; expiresAt: number }>();

function ensureProbeCache(dataDir: string): ProbeCacheState {
  if (probeCache && probeCache.dataDir === dataDir) return probeCache;
  const filePath = path.join(dataDir, 'strm-probe.json');
  const entries = new Map<string, StrmProbeEntry>();
  let hadUrls = false;
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, StrmProbeEntry>;
      const now = Date.now();
      for (const [k, v] of Object.entries(raw)) {
        // Earlier versions stored the fetched URL, which may carry credentials. Nothing reads it.
        if (v && typeof v === 'object' && 'url' in v) {
          delete v.url;
          hadUrls = true;
        }
        if (v && typeof v === 'object' && typeof v.probedAt === 'number' && now - v.probedAt < PROBE_CACHE_TTL_MS) {
          entries.set(k, v);
        }
      }
    }
  } catch {
    // ignore corrupt cache file
  }
  probeCache = { dataDir, filePath, entries };
  if (hadUrls) saveProbeCache(probeCache);
  return probeCache;
}

function saveProbeCache(state: ProbeCacheState): void {
  try {
    ensurePrivateDir(path.dirname(state.filePath));
    const obj: Record<string, StrmProbeEntry> = {};
    for (const [k, v] of state.entries) {
      obj[k] = v;
    }
    writePrivateFile(state.filePath, JSON.stringify(obj));
  } catch (err) {
    log.debug('Failed to persist strm-probe cache', { err: err instanceof Error ? err.message : String(err) });
  }
}

export function getStrmProbeCacheCount(dataDir: string): number {
  return ensureProbeCache(dataDir).entries.size;
}

export function clearStrmProbeCache(dataDir: string): void {
  const state = ensureProbeCache(dataDir);
  state.entries.clear();
  directUrlCache.clear();
  try {
    if (fs.existsSync(state.filePath)) fs.unlinkSync(state.filePath);
  } catch {
    // ignore
  }
}

export function isRemoteStrmSource(source?: JellyfinMediaSource): boolean {
  return Boolean(
    source &&
      source.IsRemote &&
      source.Protocol === 'Http' &&
      source.Path &&
      /^https?:\/\//i.test(source.Path),
  );
}

export function needsStrmProbe(item: JellyfinItem, source?: JellyfinMediaSource): boolean {
  if (!isRemoteStrmSource(source)) return false;
  const src = source!;
  const container = (src.Container ?? '').trim().toLowerCase();
  const hasVideo = Boolean(src.MediaStreams?.some((s) => s.Type === 'Video'));
  const hasDuration = Boolean(src.RunTimeTicks && src.RunTimeTicks > 0);
  return container === 'strm' || !hasVideo || !hasDuration || !item.RunTimeTicks;
}

export function resolveDirectContentType(
  upstreamCt: string | null | undefined,
  fallbackContentType: string,
): string {
  const clean = upstreamCt?.trim() ?? '';
  if (/^(?:video|audio)\//i.test(clean)) return clean;
  return fallbackContentType;
}

export function invalidateDirectStrmUrl(rawUrl: string): void {
  directUrlCache.delete(rawUrl);
}

export interface DirectStrmTarget {
  url: string;
  /** The headers which may be sent to that URL. */
  headers: Record<string, string>;
}

/** Parses a URL, refusing any which is not HTTP(S): a redirect could otherwise name a local file. */
function parseHttpUrl(raw: string, base?: URL): URL {
  let url: URL | undefined;
  try {
    url = new URL(raw, base);
  } catch {
    // The parser's message would quote the URL, which may be signed.
  }
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') throw new Error('Refused a .strm URL which is not HTTP(S)');
  return url;
}

function headersFor(headers: Record<string, string> | undefined, crossOrigin: boolean): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => !crossOrigin || CROSS_ORIGIN_HEADERS.has(name.toLowerCase())),
  );
}

/**
 * Follows the redirects of a .strm URL. Throws, so that nothing gets used, if one leads somewhere other
 * than HTTP(S) or there are too many.
 */
export async function resolveDirectStrmUrl(
  rawUrl: string,
  headers?: Record<string, string>,
  forceRefresh = false,
): Promise<DirectStrmTarget> {
  if (!forceRefresh) {
    const hit = directUrlCache.get(rawUrl);
    if (hit && Date.now() < hit.expiresAt) return { url: hit.url, headers: headersFor(headers, hit.crossOrigin) };
  }

  const start = parseHttpUrl(rawUrl);
  let cur = start;
  let curRaw = rawUrl;
  // Stays set even if a later redirect leads back: another host chose that URL.
  let crossOrigin = false;
  for (let redirects = 0; ; ) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let res: Response;
    try {
      res = await fetch(curRaw, {
        method: 'GET',
        headers: { ...headersFor(headers, crossOrigin), Range: 'bytes=0-0' },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err) {
      log.debug('Failed to resolve direct STRM redirect, using the last URL reached', {
        err: sanitizeMediaOutput(err instanceof Error ? err.message : String(err), [rawUrl, curRaw], headers),
      });
      return { url: curRaw, headers: headersFor(headers, crossOrigin) };
    } finally {
      clearTimeout(timer);
    }
    void res.body?.cancel().catch(() => {});
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) break;
    if (++redirects > MAX_REDIRECTS) throw new Error('Too many redirects from a .strm URL');
    cur = parseHttpUrl(loc, cur);
    curRaw = cur.toString();
    crossOrigin ||= cur.origin !== start.origin;
  }

  if (directUrlCache.size >= DIRECT_URL_CACHE_MAX) {
    const oldest = directUrlCache.keys().next().value;
    if (oldest !== undefined) directUrlCache.delete(oldest);
  }
  directUrlCache.set(rawUrl, { url: curRaw, crossOrigin, expiresAt: Date.now() + DIRECT_URL_TTL_MS });
  return { url: curRaw, headers: headersFor(headers, crossOrigin) };
}

function buildHeaderArgs(headers?: Record<string, string>): string[] {
  if (!headers) return [];
  const args: string[] = [];
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (!v) continue;
    if (k.toLowerCase() === 'user-agent') {
      args.push('-user_agent', v);
    } else {
      lines.push(`${k}: ${v}`);
    }
  }
  if (lines.length > 0) {
    args.push('-headers', `${lines.join('\r\n')}\r\n`);
  }
  return args;
}

export function mapFormatToContainer(formatName: string | undefined): string {
  const f = (formatName ?? '').toLowerCase();
  const parts = f.split(',').map((p) => p.trim());
  if (f.includes('matroska') || f.includes('mkv')) return 'mkv';
  if (f.includes('mp4') || f.includes('mov') || f.includes('m4a')) return 'mp4';
  if (f.includes('mpegts') || f.includes('m2ts')) return 'mpegts';
  if (f.includes('webm')) return 'webm';
  if (f.includes('avi')) return 'avi';
  if (f === 'rm' || parts.includes('rm') || f.includes('rmvb')) return 'rmvb';
  if (f.includes('flv')) return 'flv';
  if (f.includes('asf') || f.includes('wmv')) return 'asf';
  if (parts.includes('mpeg') || (f.includes('mpeg') && !f.includes('mpegts'))) return 'mpeg';
  if (f.includes('ogg')) return 'ogg';
  return 'mkv';
}

function parseFrameRate(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const fps = num / den;
      if (fps > 0 && fps < 240) return fps;
    }
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n < 240 ? n : undefined;
}

function parseBitDepth(pixFmt?: string): number | undefined {
  if (!pixFmt) return undefined;
  if (pixFmt.includes('10le') || pixFmt.includes('10be') || pixFmt.includes('p010')) return 10;
  if (pixFmt.includes('12le') || pixFmt.includes('12be')) return 12;
  return 8;
}

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  level?: number;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  bit_rate?: string;
  tags?: Record<string, string>;
  disposition?: { default?: number; forced?: number };
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    bit_rate?: string;
  };
  streams?: FfprobeStream[];
}

let probesRunning = 0;
const probeQueue: (() => void)[] = [];

/** Runs at most PROBE_CONCURRENCY probes at once; the rest wait their turn. */
async function inProbeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (probesRunning < PROBE_CONCURRENCY) probesRunning++;
  else await new Promise<void>((resolve) => probeQueue.push(resolve));
  try {
    return await run();
  } finally {
    // A waiting probe takes the slot over, so the count stays.
    const next = probeQueue.shift();
    if (next) next();
    else probesRunning--;
  }
}

export async function probeStrmUrl(url: string, headers?: Record<string, string>): Promise<StrmProbeEntry | null> {
  const args = [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-rw_timeout',
    '12000000',
    '-protocol_whitelist',
    INPUT_PROTOCOLS,
    ...buildHeaderArgs(headers),
    url,
  ];
  let stdout: string;
  try {
    ({ stdout } = await inProbeSlot(() =>
      execFileAsync('ffprobe', args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }),
    ));
  } catch (err) {
    // Never log err.message: it is the whole command line, headers and URL included.
    const { code, signal, stderr } = err as { code?: number | string; signal?: string; stderr?: string };
    log.warn('ffprobe STRM failed', {
      code,
      signal: signal ?? undefined,
      stderr: sanitizeMediaOutput(stderr ?? '', [url], headers).trim().slice(-400),
    });
    return null;
  }
  try {
    const parsed = JSON.parse(stdout) as FfprobeOutput;
    const fmt = parsed.format ?? {};
    const durationSec = Number.parseFloat(fmt.duration ?? '0');
    const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0;
    const size = Number.parseInt(fmt.size ?? '0', 10) || 0;
    const bitrate = Number.parseInt(fmt.bit_rate ?? '0', 10) || (durationMs > 0 && size > 0 ? Math.round((size * 8000) / durationMs) : 0);
    const container = mapFormatToContainer(fmt.format_name);

    const streams: JellyfinMediaStream[] = [];
    for (const s of parsed.streams ?? []) {
      const idx = typeof s.index === 'number' ? s.index : streams.length;
      const tags = s.tags ?? {};
      const lang = tags.language ?? tags.LANGUAGE;
      const title = tags.title ?? tags.TITLE;
      const isDefault = s.disposition?.default === 1;
      const isForced = s.disposition?.forced === 1;
      const bitRate = s.bit_rate ? Number.parseInt(s.bit_rate, 10) || undefined : undefined;

      if (s.codec_type === 'video') {
        streams.push({
          Type: 'Video',
          Index: idx,
          Codec: s.codec_name,
          Profile: s.profile,
          Level: s.level,
          PixelFormat: s.pix_fmt,
          BitDepth: parseBitDepth(s.pix_fmt),
          Width: s.width,
          Height: s.height,
          AverageFrameRate: parseFrameRate(s.avg_frame_rate) ?? parseFrameRate(s.r_frame_rate),
          BitRate: bitRate,
          IsDefault: isDefault,
        });
      } else if (s.codec_type === 'audio') {
        streams.push({
          Type: 'Audio',
          Index: idx,
          Codec: s.codec_name,
          Profile: s.profile,
          Channels: s.channels,
          ChannelLayout: s.channel_layout,
          SampleRate: s.sample_rate ? Number.parseInt(s.sample_rate, 10) || undefined : undefined,
          BitRate: bitRate,
          Language: lang,
          Title: title,
          IsDefault: isDefault,
          IsForced: isForced,
        });
      } else if (s.codec_type === 'subtitle') {
        streams.push({
          Type: 'Subtitle',
          Index: idx,
          Codec: s.codec_name,
          Language: lang,
          Title: title,
          IsDefault: isDefault,
          IsForced: isForced,
          IsExternal: false,
          SupportsExternalStream: false,
        });
      }
    }

    if (!streams.some((s) => s.Type === 'Video')) return null;

    return {
      container,
      durationMs,
      size,
      bitrate,
      streams,
      probedAt: Date.now(),
    };
  } catch {
    // A parse error quotes the output, which can include the URL.
    log.warn('ffprobe STRM returned unusable output');
    return null;
  }
}

export async function enrichStrmItemIfNeeded(
  item: JellyfinItem,
  dataDir: string,
): Promise<{ item: JellyfinItem; probedLocally: boolean }> {
  const src = item.MediaSources?.[0];
  if (!needsStrmProbe(item, src) || !src?.Path) {
    return { item, probedLocally: false };
  }

  const cache = ensureProbeCache(dataDir);
  const cacheKey = item.Id;
  let entry = cache.entries.get(cacheKey);
  if (entry && Date.now() - entry.probedAt >= PROBE_CACHE_TTL_MS) {
    cache.entries.delete(cacheKey);
    entry = undefined;
  }

  if (!entry) {
    const existing = inFlightProbes.get(cacheKey);
    if (existing) {
      entry = (await existing) ?? undefined;
    } else {
      const task = (async (): Promise<StrmProbeEntry | null> => {
        const direct = await resolveDirectStrmUrl(src.Path!, src.RequiredHttpHeaders).catch((err: Error) => {
          log.warn('Could not probe STRM media', { itemId: item.Id, err: err.message });
          return null;
        });
        const res = direct && (await probeStrmUrl(direct.url, direct.headers));
        if (res) {
          cache.entries.set(cacheKey, res);
          while (cache.entries.size > PROBE_CACHE_MAX) {
            const oldest = cache.entries.keys().next().value;
            if (oldest === undefined) break;
            cache.entries.delete(oldest);
          }
          saveProbeCache(cache);
          log.info('Probed STRM media metadata', {
            itemId: item.Id,
            title: item.Name,
            container: res.container,
            durationMs: res.durationMs,
            size: res.size,
            streams: res.streams.length,
          });
        }
        return res;
      })().finally(() => {
        inFlightProbes.delete(cacheKey);
      });
      inFlightProbes.set(cacheKey, task);
      entry = (await task) ?? undefined;
    }
  }

  if (!entry) {
    return { item, probedLocally: false };
  }

  const runTimeTicks = entry.durationMs > 0 ? entry.durationMs * 10_000 : src.RunTimeTicks ?? item.RunTimeTicks;
  const enrichedSource: JellyfinMediaSource = {
    ...src,
    Container: entry.container,
    Size: entry.size > 0 ? entry.size : src.Size,
    Bitrate: entry.bitrate > 0 ? entry.bitrate : src.Bitrate,
    RunTimeTicks: runTimeTicks,
    MediaStreams: entry.streams,
  };
  const enrichedItem: JellyfinItem = {
    ...item,
    Container: entry.container,
    RunTimeTicks: runTimeTicks,
    MediaStreams: entry.streams,
    MediaSources: [enrichedSource, ...(item.MediaSources?.slice(1) ?? [])],
  };
  return { item: enrichedItem, probedLocally: true };
}
