import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createLogger } from '../../logger.js';
import { BilibiliDashManager } from '../../bilibili/dashManager.js';
import { isBiliId, isBiliSection, parseBiliId } from '../../bilibili/ids.js';
import {
  buildBiliDashMpd,
  buildBiliSubtitleStreams,
  mapBiliPageToPlex,
  mapBiliSummaryToPlex,
  selectBiliDashStreams,
} from '../../bilibili/mapper.js';
import { convertBiliSubtitle } from '../../bilibili/subtitle.js';
import { isLiveId, isLiveSection, parseLiveId } from '../../live/ids.js';
import { LIVE_SYNTHETIC_DURATION_MS, mapLiveRoomToPlex } from '../../live/mapper.js';
import { buildLiveHlsMasterPlaylist, LiveRemuxManager } from '../../live/remuxManager.js';
import type { JellyfinItem, JellyfinMediaSource } from '../../jellyfin/types.js';
import type { PlexRequestContext } from '../auth.js';
import {
  estimateMediaSize,
  isImageSubtitleCodec,
  makeStreamId,
  mapJellyfinItemToPlex,
  mapJellyfinStreamsToPlex,
  videoResolutionLabel,
  normalizeAudioCodec,
  normalizeContainer,
  normalizeSubtitleCodec,
  normalizeVideoCodec,
  parseStreamId,
  ticksToMs,
} from '../mapper.js';
import { buildSplitDashMpd, DashManager, isFfmpegAvailable, sanitizeSessionId } from '../playback/dashManager.js';
import { LocalHlsManager } from '../playback/localHlsManager.js';
import { classifyClient, type ClientKind, type DecisionInput, type PlaybackDecision } from '../playback/decision.js';
import {
  buildTimelineDashMpd,
  extractMasterCodecs,
  JellyfinDashManager,
  parseJellyfinHlsPlaylist,
  extractMasterSize,
} from '../playback/jellyfinDash.js';
import {
  convertedAudioBitrate,
  decideWithLimits,
  lowerLimit,
  scaledSize,
  videoShare,
  type AskedLimits,
} from '../playback/limits.js';
import {
  enrichStrmItemIfNeeded,
  invalidateDirectStrmUrl,
  isRemoteStrmSource,
  resolveDirectContentType,
  resolveDirectStrmUrl,
} from '../playback/strmProbe.js';
import { sendEmptyOk, sendHttpError, sendPlex, type PlexNode } from '../serializer.js';
import { PLEX_LIBRARY_IDENTIFIER, type PlexDeps } from '../types.js';

const log = createLogger('playback');

interface HlsProxySession {
  sessionId: string;
  jellyfinId: string;
  mediaSourceId: string;
  deviceId: string;
  playSessionId: string;
  upstreamBaseUrl: string;
  upstreamMasterUrl: string;
  apiKey: string;
  lastAccess: number;
  stopEncoding: () => Promise<void>;
}

/** The unguessable path component under which one session's assets are served without a Plex token. */
interface AssetGrant {
  token: string;
  sessionId: string;
  itemKey: string;
  lastAccess: number;
}

interface StoredPlayDecision {
  ratingKey: string;
  itemId: string;
  mediaSourceId: string;
  decision: PlaybackDecision;
  audioStreamIndex?: number;
  audioRelativeIndex?: number;
  subtitleStreamIndex?: number;
  subtitleProfileFormat?: SoftSubtitleFormat | null;
  createdAt: number;
}

const hlsSessions = new Map<string, HlsProxySession>();
const sessionDecisions = new Map<string, StoredPlayDecision>();
// Generous because a paused player which sends no ping makes no requests at all.
const ASSET_IDLE_MS = 30 * 60 * 1000;
const SIGNATURE_PARAM = 'j2pSig';
// ASS files can embed fonts, so this is far above any plain subtitle.
const SUBTITLE_MAX_BYTES = 32 * 1024 * 1024;

// What Jellyfin's HLS output references, relative to /videos/{itemId}/.
const HLS_ASSET_PATHS = [
  /^(?:main|live)\.m3u8$/,
  /^hls1?\/[A-Za-z0-9_-]+\/(?:-1|\d+)\.(?:ts|mp4|m4s|aac|m4a|mp3)$/,
  /^[A-Za-z0-9_-]+\/Subtitles\/\d+\/(?:subtitles\.m3u8|[Ss]tream\.vtt)$/,
  /^Trickplay\/\d+\/(?:tiles\.m3u8|\d+\.jpg)$/,
];
const urlSigningKey = crypto.randomBytes(32);
const assetGrants = new Map<string, AssetGrant>();
const assetTokensBySession = new Map<string, string>();
let sweepTimer: NodeJS.Timeout | null = null;
let sharedJellyfinDash: JellyfinDashManager | null = null;
let sharedBilibiliDash: BilibiliDashManager | null = null;
let sharedLiveRemux: LiveRemuxManager | null = null;
let sharedLocalDash: DashManager | null = null;
let sharedLocalHls: LocalHlsManager | null = null;

export function getJellyfinDashManager(): JellyfinDashManager {
  if (!sharedJellyfinDash) {
    sharedJellyfinDash = new JellyfinDashManager();
  }
  return sharedJellyfinDash;
}

export function getBilibiliDashManager(): BilibiliDashManager {
  if (!sharedBilibiliDash) {
    sharedBilibiliDash = new BilibiliDashManager();
  }
  return sharedBilibiliDash;
}

export function getLiveRemuxManager(transcodeDir?: string): LiveRemuxManager {
  if (!sharedLiveRemux) {
    sharedLiveRemux = new LiveRemuxManager(transcodeDir ?? '/tmp/jellyfin2plex-transcode');
  }
  return sharedLiveRemux;
}

export function getLocalDashManager(transcodeDir?: string): DashManager {
  if (!sharedLocalDash) {
    sharedLocalDash = new DashManager(`${transcodeDir ?? '/tmp/jellyfin2plex-transcode'}/strm`);
  }
  return sharedLocalDash;
}

export function getLocalHlsManager(transcodeDir?: string): LocalHlsManager {
  if (!sharedLocalHls) {
    sharedLocalHls = new LocalHlsManager(`${transcodeDir ?? '/tmp/jellyfin2plex-transcode'}/localhls`);
  }
  return sharedLocalHls;
}

export function disposePlaybackManagers(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  assetGrants.clear();
  assetTokensBySession.clear();
  sharedJellyfinDash?.dispose();
  sharedJellyfinDash = null;
  sharedBilibiliDash?.dispose();
  sharedBilibiliDash = null;
  sharedLiveRemux?.dispose();
  sharedLiveRemux = null;
  sharedLocalDash?.dispose();
  sharedLocalDash = null;
  sharedLocalHls?.dispose();
  sharedLocalHls = null;
  hlsSessions.clear();
  sessionDecisions.clear();
}

/** Stops everything served under a token, so that nothing is left which its URLs could reach. */
function stopAssets(token: string): Promise<void> {
  getJellyfinDashManager().stopSession(token);
  getBilibiliDashManager().stopSession(token);
  getLiveRemuxManager().stopSession(token);
  getLocalDashManager().stopSession(token);
  getLocalHlsManager().stopSession(token);
  const hls = hlsSessions.get(token);
  hlsSessions.delete(token);
  return hls ? hls.stopEncoding().catch(() => {}) : Promise.resolve();
}

function revokeAssetToken(token: string): Promise<void> {
  const grant = assetGrants.get(token);
  if (grant) {
    assetGrants.delete(token);
    if (assetTokensBySession.get(grant.sessionId) === token) assetTokensBySession.delete(grant.sessionId);
  }
  return stopAssets(token);
}

/**
 * The token for a session's asset URLs, replaced when the session moves on to another item. The playback
 * managers know the session by it; the client's own session ID, which may be easy to guess, is in no URL.
 */
export function issueAssetToken(sessionId: string, itemKey: string): string {
  if (!sweepTimer) {
    sweepTimer = setInterval(() => {
      for (const [token, grant] of assetGrants) {
        if (Date.now() - grant.lastAccess > ASSET_IDLE_MS) void revokeAssetToken(token);
      }
    }, 60_000);
    sweepTimer.unref?.();
  }
  const previous = assetTokensBySession.get(sessionId);
  const grant = previous ? assetGrants.get(previous) : undefined;
  if (grant && grant.itemKey === itemKey) {
    grant.lastAccess = Date.now();
    return grant.token;
  }
  if (previous) void revokeAssetToken(previous);
  const token = crypto.randomBytes(16).toString('hex');
  assetGrants.set(token, { token, sessionId, itemKey, lastAccess: Date.now() });
  assetTokensBySession.set(sessionId, token);
  return token;
}

/** The query as it is signed and forwarded: no secrets, Plex client parameters or signature. */
function canonicalAssetQuery(params: URLSearchParams): string {
  const qs = new URLSearchParams(params);
  for (const key of Array.from(qs.keys())) {
    if (/^(?:api_?key|static|x-plex-.*)$/i.test(key) || key === SIGNATURE_PARAM) qs.delete(key);
  }
  return qs.toString();
}

function signHlsAsset(token: string, assetPath: string, query: string): string {
  return crypto.createHmac('sha256', urlSigningKey).update([token, assetPath, query].join('\n')).digest('base64url');
}

/** Appends a signature, so that only the exact URLs handed out in a playlist can be fetched. */
export function hlsUrlSigner(token: string): (assetPath: string, query: string) => string {
  return (assetPath, query) => {
    const canonical = canonicalAssetQuery(new URLSearchParams(query));
    const signature = `${SIGNATURE_PARAM}=${signHlsAsset(token, assetPath, canonical)}`;
    return `${assetPath}?${canonical ? `${canonical}&` : ''}${signature}`;
  };
}

function preferAssSidecar(deps: PlexDeps): boolean {
  return (deps.store.getState().assSubtitleMode ?? deps.config.assSubtitleMode) === 'sidecar';
}

export type SoftSubtitleFormat = 'srt' | 'vtt' | 'ass';

export function normalizeSoftSubtitleFormat(raw?: string | null): SoftSubtitleFormat | null {
  const v = (raw ?? '').trim().toLowerCase().replace(/^\.+/, '');
  if (v === 'srt' || v === 'subrip') return 'srt';
  if (v === 'vtt' || v === 'webvtt') return 'vtt';
  if (v === 'ass' || v === 'ssa') return 'ass';
  return null;
}

export function parseSubtitleProfileFormat(profileExtra?: string | null): SoftSubtitleFormat | null {
  if (!profileExtra) return null;
  let target: SoftSubtitleFormat | null = null;
  for (const part of profileExtra.split('+')) {
    const trimmed = part.trim();
    const m = trimmed.match(/^([a-z0-9_-]+)\(([^)]*)\)$/i);
    if (!m) continue;
    const verb = m[1].toLowerCase();
    if (
      verb !== 'add-transcode-target' &&
      verb !== 'add-transcode-target-codec' &&
      verb !== 'append-transcode-target-codec'
    ) {
      continue;
    }
    const args = new URLSearchParams(m[2]);
    if (args.get('type') !== 'subtitleProfile') continue;
    const ctxVal = (args.get('context') ?? '').trim().toLowerCase();
    if (ctxVal && ctxVal !== 'all' && ctxVal !== 'streaming') continue;
    const protoVal = (args.get('protocol') ?? '').trim().toLowerCase();
    if (protoVal && protoVal !== 'http') continue;
    if ((args.get('replace') ?? '').trim().toLowerCase() === 'true') {
      target = null;
    }
    if (target !== null) continue;
    for (const key of ['subtitleCodec', 'container'] as const) {
      const val = args.get(key);
      if (!val) continue;
      for (const candidate of val.split(',')) {
        const norm = normalizeSoftSubtitleFormat(candidate);
        if (norm) {
          target = norm;
          break;
        }
      }
      if (target !== null) break;
    }
  }
  return target;
}

export function resolveTranscodeSubtitleFormat(opts: {
  queryFormat?: string | null;
  profileExtra?: string | null;
  sessionProfileFormat?: SoftSubtitleFormat | null;
  clientKind: ClientKind;
}): SoftSubtitleFormat {
  return (
    normalizeSoftSubtitleFormat(opts.queryFormat) ??
    parseSubtitleProfileFormat(opts.profileExtra) ??
    opts.sessionProfileFormat ??
    (opts.clientKind === 'web' ? 'ass' : 'srt')
  );
}

export function subtitleContentType(format: SoftSubtitleFormat): string {
  if (format === 'vtt') return 'text/vtt; charset=utf-8';
  if (format === 'ass') return 'text/x-ssa; charset=utf-8';
  return 'application/x-subrip; charset=utf-8';
}

/**
 * Cleans ASS override tags (e.g. {\fad(1000,0)\pos(960,20)}) when serving SRT/VTT sidecar subtitles,
 * strips Jellyfin's invalid legacy Region header/cue settings for WebVTT,
 * and preserves raw ASS content untouched.
 */
export function cleanSubtitleText(raw: string, format: SoftSubtitleFormat): string {
  if (format === 'ass') return raw;
  // Subtitles come from untrusted media, so every pattern here has to run in linear time: a match must not
  // be able to start at each of many positions and then scan the same long run again.
  let cleaned = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\{\\[^{}]*\}/g, '')
    .replace(/\\N/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\h/g, ' ');
  if (format === 'vtt') {
    cleaned = cleaned
      .replace(/^[ \t]*Region:[^\n]*\n?/gmi, '')
      .split('\n')
      .map((line) =>
        line.includes('-->')
          ? line
              .replace(/(?<!\s)\s+region:[^\s]+/gi, '')
              .replace(/(?<!\s)\s+line:\d+%/gi, '')
              .trimEnd()
          : line,
      )
      .join('\n')
      .replace(/^(WEBVTT[^\n]*)\n{3,}/, '$1\n\n')
      .replace(/^(WEBVTT[^\n]*)\n(?!\n)/, '$1\n\n');
  }
  return cleaned;
}

/** The body as text, or undefined once it proves longer than a subtitle may be. */
async function readSubtitleText(upstream: Response): Promise<string | undefined> {
  if (!upstream.body) return '';
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(Buffer.concat(chunks, length));
    length += value.length;
    if (length > SUBTITLE_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      log.warn('Refused an oversized subtitle', { limitBytes: SUBTITLE_MAX_BYTES });
      return undefined;
    }
    chunks.push(value);
  }
}

function getSelectedStreams(item: JellyfinItem, source: JellyfinMediaSource, ratingKey: string, deps: PlexDeps) {
  const streams = source.MediaStreams ?? item.MediaStreams ?? [];
  const audioStreams = streams.filter((s) => s.Type === 'Audio');
  const sel = deps.store.getTrackSelection(ratingKey);
  const audio =
    (sel.audioStreamIndex !== undefined
      ? audioStreams.find((s) => s.Index === sel.audioStreamIndex)
      : undefined) ??
    audioStreams.find((s) => s.IsDefault) ??
    audioStreams[0];
  const audioRelativeIndex = audio ? Math.max(0, audioStreams.indexOf(audio)) : 0;
  const selectedSub =
    sel.subtitleStreamIndex !== undefined && sel.subtitleStreamIndex >= 0
      ? streams.find((s) => s.Type === 'Subtitle' && s.Index === sel.subtitleStreamIndex)
      : undefined;
  return { streams, audio, audioRelativeIndex, selectedSub, sel };
}

function parseRatingKeyFromPlayPath(rawPath: string): string | null {
  if (!rawPath) return null;
  const decoded = decodeURIComponent(rawPath);
  const m = decoded.match(/\/library\/metadata\/(\d+|[0-9a-f]{32})/i);
  if (m) return m[1];
  if (/^\d+$/.test(decoded) || /^[0-9a-f]{32}$/i.test(decoded)) return decoded;
  return null;
}

/** The video bitrate limit a request names, in kbps. */
function askedBitrateKbps(ctx: PlexRequestContext): number | undefined {
  const raw = ctx.url.searchParams.get('maxVideoBitrate') ?? ctx.url.searchParams.get('videoBitrate');
  return raw ? Number.parseInt(raw, 10) || undefined : undefined;
}

function askedLimits(ctx: PlexRequestContext): AskedLimits {
  const params = ctx.url.searchParams;
  return {
    profileExtra: ctx.profileExtra,
    videoResolution: params.get('videoResolution') ?? params.get('maxVideoResolution') ?? undefined,
    maxAudioChannels: Number.parseInt(params.get('maxAudioChannels') ?? '', 10) || undefined,
  };
}

/**
 * The decision a stream is started by: the one already made, unless it left the video as it is and the start
 * request names limits which need it converted.
 */
function decisionAtStart(
  stored: PlaybackDecision | undefined,
  input: DecisionInput,
  asked: AskedLimits,
): PlaybackDecision {
  if (stored?.videoDecision === 'transcode') return stored;
  const fresh = decideWithLimits(input, asked);
  return stored && fresh.videoDecision !== 'transcode' ? stored : fresh;
}

/** Asks Jellyfin to keep to the decision: not to copy what is to be converted, and to scale down. */
function limitStream(
  params: Record<string, string | number | boolean | undefined>,
  decision: PlaybackDecision,
  transcodeVideo: boolean,
  transcodeAudio: boolean,
): void {
  if (transcodeVideo) params.AllowVideoStreamCopy = false;
  if (transcodeAudio) params.AllowAudioStreamCopy = false;
  if (decision.maxWidth) {
    params.MaxWidth = decision.maxWidth;
    params.MaxHeight = decision.maxHeight;
  }
}

async function resolvePlayItem(ctx: PlexRequestContext, deps: PlexDeps): Promise<{
  ratingKey: string;
  item: JellyfinItem;
  source: JellyfinMediaSource;
  probedLocally: boolean;
} | null> {
  const pathParam = ctx.url.searchParams.get('path') ?? ctx.url.searchParams.get('key') ?? '';
  const ratingKey = parseRatingKeyFromPlayPath(pathParam);
  if (!ratingKey) return null;
  const jfId = deps.store.getJellyfinId(ratingKey);
  if (!jfId) return null;
  const rawItem = await deps.jellyfin.getItem(jfId);
  const { item, probedLocally } = await enrichStrmItemIfNeeded(rawItem, deps.config.dataDir);
  const source = item.MediaSources?.[0];
  if (!source) return null;
  return { ratingKey, item, source, probedLocally };
}

function pipeWebStream(res: ServerResponse, webBody: ReadableStream<Uint8Array> | null): void {
  if (!webBody) {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(webBody as WebReadableStream<Uint8Array>);
  nodeStream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.on('close', () => {
    nodeStream.destroy();
  });
  nodeStream.pipe(res);
}

/**
 * Strips api_key from Jellyfin playlist URLs and rewrites relative HLS links
 * so clients always fetch through our proxy endpoint with NO leaked Jellyfin secret.
 */
export function rewriteHlsPlaylist(
  content: string,
  sessionId: string,
  subDirPrefix = '',
  sign?: (assetPath: string, query: string) => string,
): string {
  const safeId = encodeURIComponent(sessionId);
  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." inside tags like #EXT-X-MAP:URI="..."
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          const clean = stripApiKeyFromPath(uri, subDirPrefix, sign);
          return `URI="/video/:/transcode/universal/session/${safeId}/${clean}"`;
        });
      }
      const clean = stripApiKeyFromPath(trimmed, subDirPrefix, sign);
      return `/video/:/transcode/universal/session/${safeId}/${clean}`;
    })
    .join('\n');
}

function stripApiKeyFromPath(
  rawUri: string,
  subDirPrefix: string,
  sign?: (assetPath: string, query: string) => string,
): string {
  const [rawPath, rawQuery] = rawUri.split('?');
  const normalizedPath = rawPath.replace(/^\/+/, '');
  const fullPath =
    subDirPrefix && !normalizedPath.startsWith(subDirPrefix) && !normalizedPath.includes('/')
      ? `${subDirPrefix}${normalizedPath}`
      : normalizedPath;
  if (sign) {
    // Resolve ./ and ../ here: the signature has to cover the path the client will actually request.
    const assetPath = /(^|\/)\.\.?(\/|$)/.test(normalizedPath)
      ? new URL(`${subDirPrefix}${normalizedPath}`, 'http://playlist/').pathname.slice(1)
      : fullPath;
    return sign(assetPath, rawQuery ?? '');
  }
  if (!rawQuery) return fullPath;
  const qs = new URLSearchParams(rawQuery);
  qs.delete('api_key');
  qs.delete('ApiKey');
  const qStr = qs.toString();
  return qStr ? `${fullPath}?${qStr}` : fullPath;
}

function resolveLiveSessionId(ctx: PlexRequestContext, ratingKey: string): string {
  return sanitizeSessionId(ctx.url.searchParams.get('session') || ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
}

export async function handleDecision(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const pathParam = ctx.url.searchParams.get('path') ?? ctx.url.searchParams.get('key') ?? '';
  const rawRatingKey = parseRatingKeyFromPlayPath(pathParam);
  const rawItemId = rawRatingKey ? deps.store.getJellyfinId(rawRatingKey) : undefined;
  if (rawRatingKey && rawItemId && isLiveId(rawItemId)) {
    const parsed = parseLiveId(rawItemId);
    if (!parsed) {
      sendHttpError(res, 404, 'Invalid live room');
      return;
    }
    const sec = deps.store.getSections().find((s) => isLiveSection(s));
    const protoParam = (ctx.url.searchParams.get('protocol') ?? 'hls').toLowerCase();
    const useHls = protoParam !== 'dash';
    const sessionId = resolveLiveSessionId(ctx, rawRatingKey);
    let detail;
    try {
      detail = await deps.live.getRoomDetail(parsed.platform, parsed.roomId);
    } catch (err) {
      log.warn('Live room detail failed in decision', {
        platform: parsed.platform,
        roomId: parsed.roomId,
        err: err instanceof Error ? err.message : String(err),
      });
      sendHttpError(res, 502, 'Live room unavailable');
      return;
    }
    if (!detail.status) {
      sendHttpError(res, 503, '主播当前未开播');
      return;
    }
    const metaNode = mapLiveRoomToPlex(detail, deps.store, sec, {
      includeMedia: true,
      introduction: detail.introduction,
    });
    const mediaNode = (metaNode.Media as PlexNode[] | undefined)?.[0];
    const partNode = (mediaNode?.Part as PlexNode[] | undefined)?.[0];
    if (mediaNode && partNode) {
      mediaNode.selected = true;
      mediaNode.container = useHls ? 'mpegts' : 'mp4';
      mediaNode.protocol = useHls ? 'hls' : 'dash';
      mediaNode.videoCodec = 'h264';
      mediaNode.audioCodec = 'aac';
      partNode.selected = true;
      partNode.container = useHls ? 'mpegts' : 'mp4';
      partNode.protocol = useHls ? 'hls' : 'dash';
      partNode.decision = 'transcode';
      delete partNode.key;
      delete partNode.file;
      delete partNode.size;
      partNode.Stream = [
        {
          id: makeStreamId(Number(rawRatingKey), 0),
          streamType: 1,
          codec: 'h264',
          index: 0,
          default: true,
          decision: 'copy',
          location: 'segments-video',
          width: 1920,
          height: 1080,
        },
        {
          id: makeStreamId(Number(rawRatingKey), 1),
          streamType: 2,
          codec: 'aac',
          index: 1,
          default: true,
          selected: true,
          channels: 2,
          decision: 'copy',
          location: 'segments-audio',
        },
      ];
    }
    log.info('Live playback decision', {
      ratingKey: rawRatingKey,
      protocol: useHls ? 'hls' : 'dash',
      client: `${ctx.product}/${ctx.platform}`,
      platform: parsed.platform,
      roomId: parsed.roomId,
      title: detail.title,
    });
    sendPlex(req, res, {
      size: 1,
      allowSync: false,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec?.sectionId,
      librarySectionTitle: sec?.title,
      librarySectionUUID: sec?.uuid,
      resourceSession: sessionId,
      directPlayDecisionCode: 3000,
      directPlayDecisionText: useHls ? 'Using live remux HLS stream.' : 'Using live remux DASH stream.',
      generalDecisionCode: 1001,
      generalDecisionText: 'All streams are compatible; direct streaming.',
      transcodeDecisionCode: 1001,
      transcodeDecisionText: 'Conversion OK.',
      Metadata: [metaNode],
    });
    return;
  }
  if (rawRatingKey && rawItemId && isBiliId(rawItemId)) {
    const parsed = parseBiliId(rawItemId);
    if (!parsed) {
      sendHttpError(res, 404, 'Invalid Bilibili item');
      return;
    }
    const sec = deps.store.getSections().find((s) => isBiliSection(s));
    const protoParam = (ctx.url.searchParams.get('protocol') ?? 'hls').toLowerCase();
    const maxBitrateRaw = ctx.url.searchParams.get('maxVideoBitrate') ?? ctx.url.searchParams.get('videoBitrate');
    const maxVideoBitrateKbps = maxBitrateRaw ? Number.parseInt(maxBitrateRaw, 10) || undefined : undefined;
    const sessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${rawRatingKey}`);

    let detail;
    try {
      detail = await deps.bilibili.getVideoDetail(parsed.bvid);
    } catch (err) {
      log.warn('Bilibili detail failed in decision', { bvid: parsed.bvid, err: err instanceof Error ? err.message : String(err) });
      sendHttpError(res, 502, 'Bilibili metadata unavailable');
      return;
    }
    const pageObj =
      parsed.kind === 'page'
        ? detail.pages.find((p) => p.cid === parsed.cid || p.page === parsed.page) ?? {
            cid: parsed.cid,
            page: parsed.page,
            part: `P${parsed.page}`,
            durationSec: detail.durationSec,
          }
        : detail.pages[0];
    const cid = parsed.kind === 'page' ? parsed.cid : pageObj?.cid || detail.cid;
    const durationMs = Math.max(1000, ((parsed.kind === 'page' ? pageObj?.durationSec : detail.durationSec) || detail.durationSec) * 1000);
    const subtitles = cid > 0 ? await deps.bilibili.getSubtitles(parsed.bvid, cid).catch(() => []) : [];
    const selectedSubtitleIndex = deps.store.getTrackSelection(rawRatingKey).subtitleStreamIndex;
    const metaNode =
      parsed.kind === 'page' && pageObj
        ? mapBiliPageToPlex(detail, pageObj, deps.store, sec, {
            includeMedia: true,
            subtitles,
            selectedSubtitleIndex,
          })
        : mapBiliSummaryToPlex(detail, deps.store, sec, {
            includeMedia: true,
            width: detail.dimension?.width,
            height: detail.dimension?.height,
            subtitles,
            selectedSubtitleIndex,
          });

    if (protoParam === 'dash' && cid > 0) {
      try {
        const prefQn = deps.bilibili.getPreferredQuality();
        const playUrl = await deps.bilibili.getPlayUrl(parsed.bvid, cid, prefQn);
        const { video, audio } = selectBiliDashStreams(playUrl, maxVideoBitrateKbps, prefQn);
        if (video) {
          const assetId = issueAssetToken(sessionId, rawRatingKey);
          const effDurationMs = playUrl.timelength > 0 ? playUrl.timelength : durationMs;
          const mpd = buildBiliDashMpd({ sessionId: assetId, durationMs: effDurationMs, video, audio });
          const signature = `bili:${parsed.bvid}:${cid}:${prefQn}:${video.id}:${video.codecid}:${audio?.id ?? 0}:${maxVideoBitrateKbps ?? 0}`;
          getBilibiliDashManager().registerSession({
            sessionId: assetId,
            signature,
            bvid: parsed.bvid,
            aid: detail.aid,
            cid,
            title: detail.title,
            durationMs: effDurationMs,
            videoUrls: video.urls,
            audioUrls: audio?.urls ?? [],
            videoMime: video.mimeType,
            audioMime: audio?.mimeType ?? 'audio/mp4',
            mpd,
          });

          const videoCodec = video.codecs.toLowerCase().startsWith('hev') || video.codecs.toLowerCase().startsWith('hvc') ? 'hevc' : 'h264';
          const mediaNode = (metaNode.Media as PlexNode[] | undefined)?.[0];
          const partNode = (mediaNode?.Part as PlexNode[] | undefined)?.[0];
          if (mediaNode && partNode) {
            mediaNode.selected = true;
            mediaNode.container = 'mp4';
            mediaNode.protocol = 'dash';
            mediaNode.videoCodec = videoCodec;
            mediaNode.audioCodec = 'aac';
            mediaNode.width = video.width || mediaNode.width;
            mediaNode.height = video.height || mediaNode.height;
            mediaNode.duration = effDurationMs;
            mediaNode.bitrate = Math.round(((video.bandwidth || 0) + (audio?.bandwidth || 0)) / 1000) || 4000;
            partNode.selected = true;
            partNode.container = 'mp4';
            partNode.protocol = 'dash';
            partNode.decision = 'transcode';
            partNode.duration = effDurationMs;
            delete partNode.key;
            delete partNode.file;
            delete partNode.size;
            partNode.Stream = [
              {
                id: makeStreamId(Number(rawRatingKey), 0),
                streamType: 1,
                codec: videoCodec,
                index: 0,
                default: true,
                decision: 'copy',
                location: 'segments-video',
                width: video.width || 1920,
                height: video.height || 1080,
              },
              ...(audio
                ? [
                    {
                      id: makeStreamId(Number(rawRatingKey), 1),
                      streamType: 2,
                      codec: 'aac',
                      index: 1,
                      default: true,
                      selected: true,
                      channels: 2,
                      decision: 'copy',
                      location: 'segments-audio',
                    },
                  ]
                : []),
              ...buildBiliSubtitleStreams(Number(rawRatingKey), subtitles, selectedSubtitleIndex),
            ];
          }
          log.info('Bilibili DASH decision', {
            ratingKey: rawRatingKey,
            bvid: parsed.bvid,
            cid,
            qualityId: video.id,
            codec: video.codecs,
            size: `${video.width}x${video.height}`,
            audioCodec: audio?.codecs,
          });
          sendPlex(req, res, {
            size: 1,
            allowSync: false,
            identifier: PLEX_LIBRARY_IDENTIFIER,
            librarySectionID: sec?.sectionId,
            librarySectionTitle: sec?.title,
            librarySectionUUID: sec?.uuid,
            resourceSession: sessionId,
            directPlayDecisionCode: 3000,
            directPlayDecisionText: 'Using Bilibili DASH stream.',
            generalDecisionCode: 1001,
            generalDecisionText: 'All streams are compatible; direct streaming.',
            transcodeDecisionCode: 1001,
            transcodeDecisionText: 'Conversion OK.',
            Metadata: [metaNode],
          });
          return;
        }
      } catch (err) {
        log.warn('Bilibili DASH decision failed, falling back to directplay MP4', {
          bvid: parsed.bvid,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const mediaNode = (metaNode.Media as PlexNode[] | undefined)?.[0];
    const partNode = (mediaNode?.Part as PlexNode[] | undefined)?.[0];
    if (mediaNode && partNode) {
      mediaNode.selected = true;
      partNode.selected = true;
      partNode.decision = 'directplay';
    }
    sendPlex(req, res, {
      size: 1,
      allowSync: false,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec?.sectionId,
      librarySectionTitle: sec?.title,
      librarySectionUUID: sec?.uuid,
      resourceSession: sessionId,
      mdeDecisionCode: 1000,
      mdeDecisionText: 'Direct play OK.',
      Metadata: [metaNode],
    });
    return;
  }

  const resolved = await resolvePlayItem(ctx, deps);
  if (!resolved) {
    sendHttpError(res, 404, 'Media item not found');
    return;
  }
  const { ratingKey, item, source } = resolved;
  const sec = await deps.jellyfin.findSectionForItem(item);
  const { streams, audio, audioRelativeIndex, selectedSub, sel } = getSelectedStreams(item, source, ratingKey, deps);
  const video = streams.find((s) => s.Type === 'Video');

  const container = normalizeContainer(source.Container ?? item.Container, source.Path ?? item.Path);
  const videoCodec = normalizeVideoCodec(video?.Codec);
  const audioCodec = normalizeAudioCodec(audio?.Codec);
  const durationMs = ticksToMs(source.RunTimeTicks ?? item.RunTimeTicks) ?? 0;
  const sourceBitrateKbps = source.Bitrate ? Math.round(source.Bitrate / 1000) : 4000;

  const protoParam = (ctx.url.searchParams.get('protocol') ?? 'hls').toLowerCase();
  const protocol: 'http' | 'hls' | 'dash' =
    protoParam === 'dash' ? 'dash' : protoParam === 'http' ? 'http' : 'hls';
  const maxVideoBitrateKbps = askedBitrateKbps(ctx);
  const clientKind = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName);

  const decision = decideWithLimits({
    sourceWidth: video?.Width,
    sourceHeight: video?.Height,
    bitDepth: video?.BitDepth,
    container,
    videoCodec,
    audioCodec,
    audioChannels: audio?.Channels ?? 2,
    selectedSubtitleCodec: selectedSub ? normalizeSubtitleCodec(selectedSub.Codec) : undefined,
    selectedSubtitleIsExternal: Boolean(selectedSub?.IsExternal),
    directPlayRequested: ctx.url.searchParams.get('directPlay') !== '0',
    directStreamRequested: ctx.url.searchParams.get('directStream') !== '0',
    protocol,
    subtitlesMode: (ctx.url.searchParams.get('subtitles') ?? 'auto').toLowerCase(),
    maxVideoBitrateKbps,
    sourceBitrateKbps,
    platform: ctx.platform,
    product: ctx.product,
    device: ctx.device,
    profileName: ctx.profileName,
    preferAssSidecar: preferAssSidecar(deps),
    isRemoteStrm: isRemoteStrmSource(source),
  }, askedLimits(ctx));

  const exposeEmbeddedSubtitleKeys = clientKind !== 'native';
  const metaNode = mapJellyfinItemToPlex(item, deps.store, sec, {
    includeMedia: true,
    includeFullStreams: true,
    includeDetails: true,
    exposeEmbeddedSubtitleKeys,
  });

  const sessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
  const subtitleProfileFormat = parseSubtitleProfileFormat(ctx.profileExtra);
  const stored: StoredPlayDecision = {
    ratingKey,
    itemId: item.Id,
    mediaSourceId: source.Id ?? item.Id,
    decision,
    audioStreamIndex: audio?.Index,
    audioRelativeIndex,
    subtitleStreamIndex: selectedSub?.Index,
    subtitleProfileFormat,
    createdAt: Date.now(),
  };
  sessionDecisions.set(sessionId, stored);
  sessionDecisions.set(`${ctx.clientId}:${ratingKey}`, stored);

  const mediaList = metaNode.Media as PlexNode[] | undefined;
  const mediaNode = mediaList?.[0];
  const partNode = (mediaNode?.Part as PlexNode[] | undefined)?.[0];

  if (mediaNode && partNode) {
    mediaNode.selected = true;
    partNode.selected = true;

    if (decision.kind === 'directplay') {
      partNode.decision = 'directplay';
      const mappedStreams = partNode.Stream as PlexNode[] | undefined;
      if (mappedStreams) {
        for (const st of mappedStreams) {
          st.location = st.key ? 'sidecar' : 'direct';
        }
      }
    } else {
      mediaNode.container = decision.targetContainer;
      mediaNode.protocol = decision.targetProtocol;
      mediaNode.videoCodec = decision.targetVideoCodec;
      mediaNode.audioCodec = decision.targetAudioCodec;
      if (decision.maxWidth) {
        const size = scaledSize(decision, video?.Width ?? 0, video?.Height ?? 0);
        mediaNode.width = size.width;
        mediaNode.height = size.height;
        mediaNode.videoResolution = videoResolutionLabel(size.width, size.height);
      }

      partNode.container = decision.targetContainer;
      partNode.protocol = decision.targetProtocol;
      partNode.decision = 'transcode';
      delete partNode.key;
      delete partNode.file;
      delete partNode.size;

      const outStreams = mapJellyfinStreamsToPlex(
        streams,
        Number(ratingKey),
        source,
        sel.audioStreamIndex,
        sel.subtitleStreamIndex,
        exposeEmbeddedSubtitleKeys,
      );
      for (const st of outStreams) {
        if (st.streamType === 1) {
          st.codec = decision.targetVideoCodec;
          st.decision = decision.videoDecision;
          st.location = 'segments-video';
          if (decision.maxWidth) Object.assign(st, scaledSize(decision, video?.Width ?? 0, video?.Height ?? 0));
        } else if (st.streamType === 2 && st.selected) {
          st.codec = decision.targetAudioCodec;
          st.decision = decision.audioDecision;
          st.location = 'segments-audio';
        } else if (st.streamType === 3 && st.selected) {
          if (decision.burnSubtitles) {
            st.decision = 'burn';
            st.location = 'burn';
            st.burn = true;
            delete st.key;
            delete st.format;
          } else if (isImageSubtitleCodec(String(st.codec ?? ''))) {
            delete st.key;
            delete st.format;
            st.selected = false;
          } else {
            st.decision = 'copy';
            st.location = 'sidecar';
            const fmt = clientKind === 'native' && st.codec === 'ass' ? 'ass' : 'srt';
            st.key = `/library/streams/${st.id}?format=${fmt}`;
            st.format = fmt;
          }
        }
      }
      partNode.Stream = outStreams;
    }
  }

  const mc: Record<string, unknown> = {
    size: 1,
    allowSync: false,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    librarySectionID: sec?.sectionId,
    librarySectionTitle: sec?.title,
    librarySectionUUID: sec?.uuid,
    resourceSession: sessionId,
    Metadata: [metaNode],
  };

  if (decision.kind === 'directplay') {
    mc.mdeDecisionCode = 1000;
    mc.mdeDecisionText = 'Direct play OK.';
  } else {
    mc.directPlayDecisionCode = decision.directPlayDecisionCode ?? 3000;
    mc.directPlayDecisionText = decision.directPlayDecisionText ?? 'Direct play not available.';
    mc.generalDecisionCode = decision.generalDecisionCode;
    mc.generalDecisionText = decision.generalDecisionText;
    mc.transcodeDecisionCode = decision.transcodeDecisionCode ?? 1001;
    mc.transcodeDecisionText = decision.transcodeDecisionText ?? 'Conversion OK.';
  }

  log.info('Playback decision', {
    ratingKey,
    title: item.Name,
    client: `${ctx.product}/${ctx.platform}/${ctx.profileName}`,
    container,
    videoCodec,
    audioCodec,
    protocol,
    kind: decision.kind,
    videoDecision: decision.videoDecision,
    audioDecision: decision.audioDecision,
    reasons: decision.reasons,
    durationMs,
  });

  if (
    decision.kind === 'transcode' &&
    !decision.burnSubtitles &&
    selectedSub &&
    !selectedSub.IsExternal &&
    !isImageSubtitleCodec(normalizeSubtitleCodec(selectedSub.Codec))
  ) {
    const subCodec = normalizeSubtitleCodec(selectedSub.Codec);
    const fmt = clientKind === 'native' && subCodec === 'ass' ? 'ass' : 'srt';
    const warmFmt: SoftSubtitleFormat = subtitleProfileFormat ?? (clientKind === 'web' ? 'ass' : fmt);
    const warmUrl = deps.jellyfin.buildUrl(
      `/Videos/${item.Id}/${source.Id ?? item.Id}/Subtitles/${selectedSub.Index}/Stream.${warmFmt}`,
    );
    void fetch(warmUrl, { headers: deps.jellyfin.authHeaders() })
      .then((r) => r.body?.cancel().catch(() => {}))
      .catch(() => {});
  }

  sendPlex(req, res, mc);
}

export async function handleDirectPart(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  partId: string,
): Promise<void> {
  const jfId = deps.store.getJellyfinId(partId);
  if (!jfId) {
    sendHttpError(res, 404, 'Part not found');
    return;
  }

  if (isLiveId(jfId)) {
    sendHttpError(res, 404, 'Live stream requires HLS or DASH');
    return;
  }

  if (isBiliId(jfId)) {
    const parsed = parseBiliId(jfId);
    if (!parsed) {
      sendHttpError(res, 404, 'Invalid Bilibili part');
      return;
    }
    try {
      const detail = await deps.bilibili.getVideoDetail(parsed.bvid);
      const cid = parsed.kind === 'page' ? parsed.cid : detail.cid || detail.pages[0]?.cid || 0;
      const mp4Url = await deps.bilibili.getProgressiveMp4Url(parsed.bvid, cid);
      const reqHeaders: Record<string, string> = { ...deps.bilibili.getMediaHeaders() };
      if (req.headers.range) reqHeaders.Range = String(req.headers.range);

      const controller = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const upstream = await fetch(mp4Url, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: reqHeaders,
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!upstream.ok && upstream.status !== 206) {
        sendHttpError(res, upstream.status, 'Bilibili MP4 failed');
        return;
      }
      res.statusCode = upstream.status;
      res.setHeader('Content-Type', upstream.headers.get('content-type') ?? 'video/mp4');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') ?? 'bytes');
      const cl = upstream.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      const cr = upstream.headers.get('content-range');
      if (cr) res.setHeader('Content-Range', cr);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeWebStream(res, upstream.body);
    } catch (err) {
      if (!res.headersSent) {
        log.warn('Bilibili direct MP4 error', { partId, err: err instanceof Error ? err.message : String(err) });
        sendHttpError(res, 502, 'Bilibili direct stream failed');
      }
    }
    return;
  }

  const rawItem = await deps.jellyfin.getItem(jfId);
  const { item } = await enrichStrmItemIfNeeded(rawItem, deps.config.dataDir);
  const source = item.MediaSources?.[0];
  const mediaSourceId = source?.Id ?? jfId;
  const container = normalizeContainer(source?.Container ?? item.Container, source?.Path ?? item.Path);
  const contentType =
    container === 'mp4'
      ? 'video/mp4'
      : container === 'mkv'
        ? 'video/x-matroska'
        : container === 'webm'
          ? 'video/webm'
          : 'application/octet-stream';

  const durationMs = ticksToMs(source?.RunTimeTicks ?? item.RunTimeTicks) ?? 0;
  const isRemoteStrm = isRemoteStrmSource(source);

  // Handle HEAD safely without hanging on slow remote STRM servers.
  if (req.method === 'HEAD') {
    if (isRemoteStrm) {
      const estSize = estimateMediaSize(source!, durationMs);
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', estSize);
      res.end();
      return;
    }
    const streamUrl = deps.jellyfin.buildUrl(`/Videos/${jfId}/stream`, {
      static: true,
      MediaSourceId: mediaSourceId,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const upstream = await fetch(streamUrl, {
        method: 'HEAD',
        headers: deps.jellyfin.authHeaders(),
        signal: controller.signal,
      });
      res.statusCode = upstream.ok ? 200 : upstream.status;
      res.setHeader('Content-Type', resolveDirectContentType(upstream.headers.get('content-type'), contentType));
      res.setHeader('Accept-Ranges', 'bytes');
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      res.end();
    } catch {
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (source?.Size && source.Size >= 100_000) res.setHeader('Content-Length', source.Size);
      res.end();
    } finally {
      clearTimeout(timer);
    }
    return;
  }

  // Handle remote STRM modes
  if (isRemoteStrm && deps.config.strmMode === 'redirect' && source?.Path) {
    res.statusCode = 302;
    res.setHeader('Location', source.Path);
    res.end();
    return;
  }

  const useProxyDirect = isRemoteStrm && deps.config.strmMode === 'proxy' && Boolean(source?.Path);
  let targetUrl = useProxyDirect
    ? await resolveDirectStrmUrl(source!.Path!, source!.RequiredHttpHeaders)
    : deps.jellyfin.buildUrl(`/Videos/${jfId}/stream`, {
        static: true,
        MediaSourceId: mediaSourceId,
      });

  const reqHeaders: Record<string, string> = useProxyDirect
    ? { ...(source?.RequiredHttpHeaders ?? {}) }
    : deps.jellyfin.authHeaders();
  if (req.headers.range) {
    reqHeaders.Range = String(req.headers.range);
  }

  const controller = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    let upstream = await fetch(targetUrl, {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'follow',
      signal: controller.signal,
    });
    if (useProxyDirect && (upstream.status === 403 || upstream.status === 410) && source?.Path) {
      void upstream.body?.cancel().catch(() => {});
      invalidateDirectStrmUrl(source.Path);
      targetUrl = await resolveDirectStrmUrl(source.Path, source.RequiredHttpHeaders, true);
      upstream = await fetch(targetUrl, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'follow',
        signal: controller.signal,
      });
    } else if (isRemoteStrm && !useProxyDirect && !upstream.ok && upstream.status !== 206 && source?.Path) {
      void upstream.body?.cancel().catch(() => {});
      log.warn('Jellyfin direct STRM stream failed, falling back to direct remote URL', {
        partId,
        status: upstream.status,
      });
      const fallbackUrl = await resolveDirectStrmUrl(source.Path, source.RequiredHttpHeaders, true);
      const fallbackHeaders: Record<string, string> = { ...(source.RequiredHttpHeaders ?? {}) };
      if (req.headers.range) fallbackHeaders.Range = String(req.headers.range);
      upstream = await fetch(fallbackUrl, {
        method: 'GET',
        headers: fallbackHeaders,
        redirect: 'follow',
        signal: controller.signal,
      });
    }
    if (!upstream.ok && upstream.status !== 206) {
      sendHttpError(res, upstream.status, 'Upstream stream failed');
      return;
    }

    res.statusCode = upstream.status;
    res.setHeader('Content-Type', resolveDirectContentType(upstream.headers.get('content-type'), contentType));
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') ?? 'bytes');
    const cl = upstream.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    const cr = upstream.headers.get('content-range');
    if (cr) res.setHeader('Content-Range', cr);

    deps.activeSessions.set(`${ctx.clientId}:${partId}`, {
      sessionId: `${ctx.clientId}:${partId}`,
      ratingKey: partId,
      jellyfinId: jfId,
      title: item.Name,
      clientId: ctx.clientId,
      product: ctx.product || 'Plex',
      platform: ctx.platform || 'Unknown',
      state: 'playing',
      positionMs: 0,
      durationMs,
      updatedAt: Date.now(),
      mode: 'directplay',
    });

    pipeWebStream(res, upstream.body);
  } catch (err) {
    if (!res.headersSent) {
      log.warn('Direct stream error', { partId, err: err instanceof Error ? err.message : String(err) });
      sendHttpError(res, 502, 'Direct stream proxy error');
    }
  }
}

export async function handleStartHLS(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const pathParam = ctx.url.searchParams.get('path') ?? ctx.url.searchParams.get('key') ?? '';
  const rawRatingKey = parseRatingKeyFromPlayPath(pathParam);
  const rawItemId = rawRatingKey ? deps.store.getJellyfinId(rawRatingKey) : undefined;
  if (rawRatingKey && rawItemId && isLiveId(rawItemId)) {
    const parsed = parseLiveId(rawItemId);
    if (!parsed) {
      sendHttpError(res, 404, 'Invalid live room');
      return;
    }
    const sessionId = resolveLiveSessionId(ctx, rawRatingKey);
    const signature = `live:hls:${parsed.platform}:${parsed.roomId}`;
    const mgr = getLiveRemuxManager(deps.config.transcodeDir);
    const assetId = issueAssetToken(sessionId, rawRatingKey);
    try {
      let master: string;
      if (mgr.hasReusableSession(assetId, signature, 'hls')) {
        master = buildLiveHlsMasterPlaylist(assetId);
      } else {
        const { detail, streams } = await deps.live.resolveStreams(parsed.platform, parsed.roomId);
        if (!detail.status || streams.length === 0) {
          sendHttpError(res, 503, '主播当前未开播或暂无可用流');
          return;
        }
        master = await mgr.startOrReuseHls(assetId, signature, streams);
        deps.activeSessions.set(sessionId, {
          sessionId,
          ratingKey: rawRatingKey,
          jellyfinId: rawItemId,
          title: `[${parsed.platform}] ${detail.userName} · ${detail.title}`,
          clientId: ctx.clientId,
          product: ctx.product || 'Plex',
          platform: ctx.platform || 'Unknown',
          state: 'playing',
          positionMs: 0,
          durationMs: LIVE_SYNTHETIC_DURATION_MS,
          updatedAt: Date.now(),
          mode: 'hls',
        });
      }
      const buf = Buffer.from(master, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(buf);
    } catch (err) {
      log.warn('Failed to start live HLS session', {
        platform: parsed.platform,
        roomId: parsed.roomId,
        err: err instanceof Error ? err.message : String(err),
      });
      sendHttpError(res, 502, 'Failed to start live HLS stream');
    }
    return;
  }
  if (rawRatingKey && rawItemId && isBiliId(rawItemId)) {
    sendHttpError(res, 404, 'Bilibili HLS not supported');
    return;
  }

  const resolved = await resolvePlayItem(ctx, deps);
  if (!resolved) {
    sendHttpError(res, 404, 'Media item not found');
    return;
  }
  const { ratingKey, item, source } = resolved;
  const sessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
  const deviceId = `j2p-${sanitizeSessionId(ctx.clientId)}`;
  const assetId = issueAssetToken(sessionId, item.Id);
  const playSessionId = `j2p-${assetId}`;
  const mediaSourceId = source.Id ?? item.Id;

  const { streams, audio, audioRelativeIndex, selectedSub } = getSelectedStreams(item, source, ratingKey, deps);
  const video = streams.find((s) => s.Type === 'Video');
  const durationMs = ticksToMs(source.RunTimeTicks ?? item.RunTimeTicks) ?? 0;
  const width = video?.Width ?? 1920;
  const height = video?.Height ?? 1080;
  const container = normalizeContainer(source.Container ?? item.Container, source.Path ?? item.Path);
  const videoCodec = normalizeVideoCodec(video?.Codec);
  const audioCodec = normalizeAudioCodec(audio?.Codec);
  const audioChannels = audio?.Channels ?? 2;
  const maxBitrateKbps =
    Number.parseInt(ctx.url.searchParams.get('videoBitrate') ?? ctx.url.searchParams.get('maxVideoBitrate') ?? '0', 10) ||
    undefined;

  const stored = sessionDecisions.get(sessionId) ?? sessionDecisions.get(`${ctx.clientId}:${ratingKey}`);
  const effectiveDecision = decisionAtStart(
    stored && stored.ratingKey === ratingKey && stored.decision.targetProtocol === 'hls' ? stored.decision : undefined,
    {
          sourceWidth: video?.Width,
          sourceHeight: video?.Height,
          bitDepth: video?.BitDepth,
          container,
          videoCodec,
          audioCodec,
          audioChannels,
          selectedSubtitleCodec: selectedSub ? normalizeSubtitleCodec(selectedSub.Codec) : undefined,
          selectedSubtitleIsExternal: Boolean(selectedSub?.IsExternal),
          directPlayRequested: false,
          directStreamRequested: ctx.url.searchParams.get('directStream') !== '0',
          protocol: 'hls',
          subtitlesMode: (ctx.url.searchParams.get('subtitles') ?? 'auto').toLowerCase(),
          maxVideoBitrateKbps: maxBitrateKbps,
          sourceBitrateKbps: source.Bitrate ? Math.round(source.Bitrate / 1000) : 4000,
          platform: ctx.platform,
          product: ctx.product,
          device: ctx.device,
          profileName: ctx.profileName,
          preferAssSidecar: preferAssSidecar(deps),
          isRemoteStrm: isRemoteStrmSource(source),
    },
    askedLimits(ctx),
  );

  const subIndex = stored?.subtitleStreamIndex ?? selectedSub?.Index;
  const audioIdx = stored?.audioStreamIndex ?? audio?.Index;
  const isRemoteStrm = isRemoteStrmSource(source);
  const burnSub =
    !isRemoteStrm &&
    (Boolean(effectiveDecision.burnSubtitles) || (ctx.url.searchParams.get('subtitles') ?? '').toLowerCase() === 'burn');
  const transcodeVideo = burnSub || effectiveDecision.videoDecision === 'transcode';
  const transcodeAudio = burnSub || effectiveDecision.audioDecision === 'transcode';
  const startSec = Number.parseInt(ctx.url.searchParams.get('offset') ?? '0', 10) || 0;

  const startLocalStrmHls = async (): Promise<void> => {
    const signature = `strm:hls:${item.Id}:${transcodeVideo}:${transcodeAudio}:${audioIdx ?? -1}:${startSec}:${maxBitrateKbps ?? 0}`;
    const targetVideoCodec = transcodeVideo ? 'h264' : videoCodec;
    const targetAudioCodec = transcodeAudio ? 'aac' : audioCodec;
    const bandwidthBps = transcodeVideo
      ? Math.min(Math.max((maxBitrateKbps ?? 6000) * 1000, 1_500_000), 20_000_000)
      : source.Bitrate ?? 6_000_000;
    const mgr = getLocalHlsManager(deps.config.transcodeDir);
    const launch = (inputUrl: string) =>
      mgr.startOrReuse({
        sessionId: assetId,
        signature,
        inputUrl,
        inputHeaders: source.RequiredHttpHeaders,
        hasAudio: Boolean(audio),
        copyVideo: !transcodeVideo,
        copyAudio: !transcodeAudio,
        audioChannels: Math.min(audioChannels, 6),
        audioRelativeIndex,
        startSec,
        durationMs,
        segmentDurationSec: 4,
        videoBitrateKbps: maxBitrateKbps,
        width,
        height,
        videoCodec: targetVideoCodec,
        audioCodec: targetAudioCodec,
        bandwidthBps,
      });
    let master: string;
    const directUrl = await resolveDirectStrmUrl(source.Path!, source.RequiredHttpHeaders);
    try {
      master = await launch(directUrl);
    } catch (firstErr) {
      log.warn('Local STRM HLS first attempt failed, refreshing direct URL and retrying', {
        sessionId,
        err: firstErr instanceof Error ? firstErr.message : String(firstErr),
      });
      invalidateDirectStrmUrl(source.Path!);
      const refreshedUrl = await resolveDirectStrmUrl(source.Path!, source.RequiredHttpHeaders, true);
      master = await launch(refreshedUrl);
    }
    deps.activeSessions.set(sessionId, {
      sessionId,
      ratingKey,
      jellyfinId: item.Id,
      title: item.Name,
      clientId: ctx.clientId,
      product: ctx.product || 'Plex',
      platform: ctx.platform || 'Unknown',
      state: 'playing',
      positionMs: startSec * 1000,
      durationMs,
      updatedAt: Date.now(),
      mode: 'hls',
    });
    log.info('Started local ffmpeg STRM HLS session', {
      sessionId,
      title: item.Name,
      container,
      videoCodec,
      audioCodec,
      copyVideo: !transcodeVideo,
      copyAudio: !transcodeAudio,
      startSec,
    });
    const buf = Buffer.from(master, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
  };

  if (isRemoteStrm && isFfmpegAvailable() && source.Path && !burnSub) {
    try {
      await startLocalStrmHls();
      return;
    } catch (err) {
      log.warn('Local STRM HLS start failed, falling back to Jellyfin', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const masterParams: Record<string, string | number | boolean | undefined> = {
    MediaSourceId: mediaSourceId,
    DeviceId: deviceId,
    PlaySessionId: playSessionId,
    VideoCodec: transcodeVideo ? 'h264' : 'h264,hevc',
    AudioCodec: transcodeAudio ? 'aac' : 'aac,ac3,eac3',
    SegmentContainer: 'mp4',
    MinSegments: 1,
    BreakOnNonKeyFrames: burnSub,
    TranscodingMaxAudioChannels: Math.min(effectiveDecision.maxAudioChannels ?? 6, 6),
    VideoBitrate: (lowerLimit(askedBitrateKbps(ctx) ?? 12000, effectiveDecision.maxVideoBitrateKbps) ?? 12000) * 1000,
    AudioBitrate: 384000,
  };
  limitStream(masterParams, effectiveDecision, transcodeVideo, transcodeAudio);

  if (audio) masterParams.AudioStreamIndex = audio.Index;
  if (subIndex !== undefined && subIndex >= 0) {
    masterParams.SubtitleStreamIndex = subIndex;
    masterParams.SubtitleMethod = burnSub ? 'Encode' : 'Hls';
  }

  const masterUrl = deps.jellyfin.buildUrl(`/videos/${item.Id}/master.m3u8`, masterParams, true);

  try {
    const upstream = await fetch(masterUrl, { headers: deps.jellyfin.authHeaders() });
    if (!upstream.ok) {
      if (isRemoteStrm && isFfmpegAvailable() && source.Path) {
        log.warn('Jellyfin HLS failed for STRM, falling back to local ffmpeg VOD HLS', {
          ratingKey,
          status: upstream.status,
        });
        await startLocalStrmHls();
        return;
      }
      sendHttpError(res, upstream.status, 'Jellyfin HLS master failed');
      return;
    }
    const masterText = await upstream.text();
    if (isRemoteStrm && isFfmpegAvailable() && source.Path && /live\.m3u8/i.test(masterText)) {
      log.warn('Jellyfin returned unprobed live.m3u8 for STRM, switching to local ffmpeg VOD HLS', {
        ratingKey,
        sessionId,
      });
      await startLocalStrmHls();
      return;
    }
    hlsSessions.set(assetId, {
      sessionId,
      stopEncoding: () => deps.jellyfin.stopActiveEncoding(deviceId, playSessionId),
      jellyfinId: item.Id,
      mediaSourceId,
      deviceId,
      playSessionId,
      upstreamBaseUrl: `${deps.jellyfin.baseUrl}/videos/${item.Id}`,
      upstreamMasterUrl: masterUrl,
      apiKey: deps.jellyfin.apiKey,
      lastAccess: Date.now(),
    });

    deps.activeSessions.set(sessionId, {
      sessionId,
      ratingKey,
      jellyfinId: item.Id,
      title: item.Name,
      clientId: ctx.clientId,
      product: ctx.product || 'Plex',
      platform: ctx.platform || 'Unknown',
      state: 'playing',
      positionMs: startSec * 1000,
      durationMs,
      updatedAt: Date.now(),
      mode: 'hls',
    });

    const rewritten = rewriteHlsPlaylist(masterText, assetId, '', hlsUrlSigner(assetId));
    const buf = Buffer.from(rewritten, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-cache');
    res.end(buf);
  } catch (err) {
    log.warn('HLS start failed', { ratingKey, err: err instanceof Error ? err.message : String(err) });
    sendHttpError(res, 502, 'Failed to start HLS stream');
  }
}

export async function handleStartDASH(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const pathParam = ctx.url.searchParams.get('path') ?? ctx.url.searchParams.get('key') ?? '';
  const rawRatingKey = parseRatingKeyFromPlayPath(pathParam);
  const rawItemId = rawRatingKey ? deps.store.getJellyfinId(rawRatingKey) : undefined;
  if (rawRatingKey && rawItemId && isLiveId(rawItemId)) {
    const parsed = parseLiveId(rawItemId);
    if (!parsed) {
      sendHttpError(res, 404, 'Invalid live room');
      return;
    }
    const sessionId = resolveLiveSessionId(ctx, rawRatingKey);
    const signature = `live:dash:${parsed.platform}:${parsed.roomId}`;
    const mgr = getLiveRemuxManager(deps.config.transcodeDir);
    const assetId = issueAssetToken(sessionId, rawRatingKey);
    try {
      let mpd: string;
      if (mgr.hasReusableSession(assetId, signature, 'dash')) {
        mpd = mgr.getRewrittenMpd(assetId) ?? '';
      } else {
        const { detail, streams } = await deps.live.resolveStreams(parsed.platform, parsed.roomId);
        if (!detail.status || streams.length === 0) {
          sendHttpError(res, 503, '主播当前未开播或暂无可用流');
          return;
        }
        mpd = await mgr.startOrReuseDash(assetId, signature, streams);
        deps.activeSessions.set(sessionId, {
          sessionId,
          ratingKey: rawRatingKey,
          jellyfinId: rawItemId,
          title: `[${parsed.platform}] ${detail.userName} · ${detail.title}`,
          clientId: ctx.clientId,
          product: ctx.product || 'Plex',
          platform: ctx.platform || 'Unknown',
          state: 'playing',
          positionMs: 0,
          durationMs: LIVE_SYNTHETIC_DURATION_MS,
          updatedAt: Date.now(),
          mode: 'dash',
        });
      }
      if (!mpd) {
        sendHttpError(res, 502, 'Live DASH manifest empty');
        return;
      }
      const buf = Buffer.from(mpd, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(buf);
    } catch (err) {
      log.warn('Failed to start live DASH session', {
        platform: parsed.platform,
        roomId: parsed.roomId,
        err: err instanceof Error ? err.message : String(err),
      });
      sendHttpError(res, 502, 'Failed to start live stream');
    }
    return;
  }
  if (rawRatingKey && rawItemId && isBiliId(rawItemId)) {
    const parsed = parseBiliId(rawItemId);
    if (!parsed) {
      sendHttpError(res, 404, 'Invalid Bilibili item');
      return;
    }
    const sessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${rawRatingKey}`);
    const maxBitrateKbps =
      Number.parseInt(ctx.url.searchParams.get('videoBitrate') ?? ctx.url.searchParams.get('maxVideoBitrate') ?? '0', 10) ||
      undefined;
    try {
      const detail = await deps.bilibili.getVideoDetail(parsed.bvid);
      const cid = parsed.kind === 'page' ? parsed.cid : detail.cid || detail.pages[0]?.cid || 0;
      const prefQn = deps.bilibili.getPreferredQuality();
      const playUrl = await deps.bilibili.getPlayUrl(parsed.bvid, cid, prefQn);
      const { video, audio } = selectBiliDashStreams(playUrl, maxBitrateKbps, prefQn);
      if (!video) {
        sendHttpError(res, 502, 'No playable Bilibili DASH video stream');
        return;
      }
      const durationMs = playUrl.timelength > 0 ? playUrl.timelength : Math.max(1000, detail.durationSec * 1000);
      const signature = `bili:${parsed.bvid}:${cid}:${prefQn}:${video.id}:${video.codecid}:${audio?.id ?? 0}:${maxBitrateKbps ?? 0}`;
      const biliDash = getBilibiliDashManager();
      const assetId = issueAssetToken(sessionId, rawRatingKey);
      let mpd = biliDash.getReusableMpd(assetId, signature);
      if (!mpd) {
        mpd = buildBiliDashMpd({ sessionId: assetId, durationMs, video, audio });
        biliDash.registerSession({
          sessionId: assetId,
          signature,
          bvid: parsed.bvid,
          aid: detail.aid,
          cid,
          title: detail.title,
          durationMs,
          videoUrls: video.urls,
          audioUrls: audio?.urls ?? [],
          videoMime: video.mimeType,
          audioMime: audio?.mimeType ?? 'audio/mp4',
          mpd,
        });
      }

      deps.activeSessions.set(sessionId, {
        sessionId,
        ratingKey: rawRatingKey,
        jellyfinId: rawItemId,
        title: detail.title,
        clientId: ctx.clientId,
        product: ctx.product || 'Plex',
        platform: ctx.platform || 'Unknown',
        state: 'playing',
        positionMs: 0,
        durationMs,
        updatedAt: Date.now(),
        mode: 'dash',
      });

      const buf = Buffer.from(mpd, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
    } catch (err) {
      log.warn('Failed to start Bilibili DASH session', {
        bvid: parsed.bvid,
        err: err instanceof Error ? err.message : String(err),
      });
      sendHttpError(res, 502, 'Failed to start Bilibili DASH stream');
    }
    return;
  }

  const resolved = await resolvePlayItem(ctx, deps);
  if (!resolved) {
    sendHttpError(res, 404, 'Media item not found');
    return;
  }
  const { ratingKey, item, source } = resolved;
  const sessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
  const assetId = issueAssetToken(sessionId, item.Id);
  const { streams, audio, audioRelativeIndex, selectedSub } = getSelectedStreams(item, source, ratingKey, deps);
  const video = streams.find((s) => s.Type === 'Video');

  const durationMs = ticksToMs(source.RunTimeTicks ?? item.RunTimeTicks) ?? 600_000;
  const width = video?.Width ?? 1920;
  const height = video?.Height ?? 1080;
  const container = normalizeContainer(source.Container ?? item.Container, source.Path ?? item.Path);
  const videoCodec = normalizeVideoCodec(video?.Codec);
  const audioCodec = normalizeAudioCodec(audio?.Codec);
  const audioChannels = audio?.Channels ?? 2;
  const audioSampleRate = audio?.SampleRate ?? 48000;
  const maxBitrateKbps =
    Number.parseInt(ctx.url.searchParams.get('videoBitrate') ?? ctx.url.searchParams.get('maxVideoBitrate') ?? '0', 10) ||
    undefined;

  const stored = sessionDecisions.get(sessionId) ?? sessionDecisions.get(`${ctx.clientId}:${ratingKey}`);
  const effectiveDecision = decisionAtStart(
    stored && stored.ratingKey === ratingKey ? stored.decision : undefined,
    {
          sourceWidth: video?.Width,
          sourceHeight: video?.Height,
          bitDepth: video?.BitDepth,
          container,
          videoCodec,
          audioCodec,
          audioChannels,
          selectedSubtitleCodec: selectedSub ? normalizeSubtitleCodec(selectedSub.Codec) : undefined,
          selectedSubtitleIsExternal: Boolean(selectedSub?.IsExternal),
          directPlayRequested: false,
          directStreamRequested: ctx.url.searchParams.get('directStream') !== '0',
          protocol: 'dash',
          subtitlesMode: (ctx.url.searchParams.get('subtitles') ?? 'auto').toLowerCase(),
          maxVideoBitrateKbps: maxBitrateKbps,
          sourceBitrateKbps: source.Bitrate ? Math.round(source.Bitrate / 1000) : 4000,
          platform: ctx.platform,
          product: ctx.product,
          device: ctx.device,
          profileName: ctx.profileName,
          preferAssSidecar: preferAssSidecar(deps),
          isRemoteStrm: isRemoteStrmSource(source),
    },
    askedLimits(ctx),
  );

  const subIndex = stored?.subtitleStreamIndex ?? selectedSub?.Index;
  const audioIdx = stored?.audioStreamIndex ?? audio?.Index;
  const burnSub = Boolean(effectiveDecision.burnSubtitles && subIndex !== undefined && subIndex >= 0);
  const transcodeVideo = burnSub || effectiveDecision.videoDecision === 'transcode';
  const transcodeAudio = burnSub || effectiveDecision.audioDecision === 'transcode';
  const isRemoteStrm = isRemoteStrmSource(source);
  let videoBitrateBps = Math.min(Math.max((maxBitrateKbps ?? 12000) * 1000, 64_000), 20_000_000);
  const limitKbps = isRemoteStrm ? undefined : lowerLimit(maxBitrateKbps, effectiveDecision.maxVideoBitrateKbps);
  const limitBps = limitKbps ? limitKbps * 1000 : undefined;
  const audioBitrateBps = transcodeAudio ? convertedAudioBitrate(limitBps) : audio?.BitRate ?? 192_000;
  if (transcodeVideo) videoBitrateBps = videoShare(videoBitrateBps, limitBps, audioBitrateBps);
  const outChannels = Math.min(audioChannels, effectiveDecision.maxAudioChannels ?? 6, 6);

  const startLocalStrmDash = async (): Promise<void> => {
    const directUrl = await resolveDirectStrmUrl(source.Path!, source.RequiredHttpHeaders);
    const startSec = Number.parseInt(ctx.url.searchParams.get('offset') ?? '0', 10) || 0;
    const localSig = `localdash:${item.Id}:${transcodeVideo}:${transcodeAudio}:${audioIdx ?? -1}:${startSec}:${videoBitrateBps}`;
    const segmentDurationSec = 6;
    const localDash = getLocalDashManager(deps.config.transcodeDir);
    localDash.startSession({
      sessionId: assetId,
      signature: localSig,
      buildInputUrl: () => directUrl,
      inputHeaders: source.RequiredHttpHeaders,
      hasAudio: Boolean(audio),
      serverSideSeek: false,
      copyVideo: !transcodeVideo,
      copyAudio: !transcodeAudio,
      videoCodec: transcodeVideo ? 'h264' : videoCodec,
      targetAudioCodec: effectiveDecision.targetAudioCodec,
      audioChannels: Math.min(audioChannels, 6),
      audioRelativeIndex,
      segmentDurationSec,
      startSec,
      videoBitrateKbps: maxBitrateKbps,
    });
    const localMpd = buildSplitDashMpd({
      sessionId: assetId,
      durationMs,
      segmentDurationSec,
      width,
      height,
      videoCodec: transcodeVideo ? 'h264' : videoCodec,
      videoBitDepth: transcodeVideo ? 8 : video?.BitDepth,
      audioCodec: transcodeAudio ? 'aac' : audioCodec,
      audioChannels: Math.min(audioChannels, 6),
      audioSampleRate: transcodeAudio ? 48000 : audioSampleRate,
      videoBitrateBps: transcodeVideo ? videoBitrateBps : source.Bitrate ?? 6_000_000,
      audioBitrateBps: transcodeAudio ? 256_000 : audio?.BitRate ?? 192_000,
      hasAudio: Boolean(audio),
    });
    deps.activeSessions.set(sessionId, {
      sessionId,
      ratingKey,
      jellyfinId: item.Id,
      title: item.Name,
      clientId: ctx.clientId,
      product: ctx.product || 'Plex',
      platform: ctx.platform || 'Unknown',
      state: 'playing',
      positionMs: startSec * 1000,
      durationMs,
      updatedAt: Date.now(),
      mode: 'dash',
    });
    log.info('Started local ffmpeg STRM DASH session', {
      sessionId,
      title: item.Name,
      container,
      videoCodec,
      audioCodec,
      copyVideo: !transcodeVideo,
      copyAudio: !transcodeAudio,
      startSec,
    });
    const buf = Buffer.from(localMpd, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-cache');
    res.end(buf);
  };

  if (isRemoteStrm && isFfmpegAvailable() && source.Path && !burnSub) {
    try {
      await startLocalStrmDash();
      return;
    } catch (err) {
      log.warn('Local STRM DASH start failed, falling back to Jellyfin', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const limitsKey = `${effectiveDecision.maxWidth ?? 0}x${effectiveDecision.maxHeight ?? 0}:${outChannels}:${limitBps ?? 0}`;
  const signature = `jfdash:${item.Id}:${transcodeVideo}:${transcodeAudio}:${burnSub}:${audioIdx ?? -1}:${subIndex ?? -1}:${videoBitrateBps}:${limitsKey}`;

  const dashMgr = getJellyfinDashManager();
  const reusedMpd = dashMgr.getReusableSession(assetId, signature);
  if (reusedMpd) {
    const buf = Buffer.from(reusedMpd, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-cache');
    res.end(buf);
    return;
  }

  const deviceId = `j2p-dash-${assetId}`;
  const playSessionId = `j2p-dash-${assetId}`;
  const mediaSourceId = source.Id ?? item.Id;

  const hlsParams: Record<string, string | number | boolean | undefined> = {
    MediaSourceId: mediaSourceId,
    DeviceId: deviceId,
    PlaySessionId: playSessionId,
    VideoCodec: transcodeVideo ? 'h264' : 'h264,hevc',
    AudioCodec: transcodeAudio ? 'aac' : 'copy',
    SegmentContainer: 'mp4',
    MinSegments: 1,
    BreakOnNonKeyFrames: transcodeVideo,
    TranscodingMaxAudioChannels: 6,
    VideoBitrate: videoBitrateBps,
    AudioBitrate: transcodeAudio ? audioBitrateBps : 384000,
  };
  hlsParams.TranscodingMaxAudioChannels = Math.min(effectiveDecision.maxAudioChannels ?? 6, 6);
  limitStream(hlsParams, effectiveDecision, transcodeVideo, transcodeAudio);
  if (audioIdx !== undefined) hlsParams.AudioStreamIndex = audioIdx;
  if (burnSub && subIndex !== undefined && subIndex >= 0) {
    hlsParams.SubtitleStreamIndex = subIndex;
    hlsParams.SubtitleMethod = 'Encode';
  }

  const masterUrl = deps.jellyfin.buildUrl(`/videos/${item.Id}/master.m3u8`, hlsParams, true);
  const mainUrl = deps.jellyfin.buildUrl(`/videos/${item.Id}/main.m3u8`, hlsParams, true);

  let mpd: string;
  try {
    // One after the other: asked at once, Jellyfin can fail the first transcode it is ever asked for, as
    // both requests create its marker file.
    const masterRes = await fetch(masterUrl, { headers: deps.jellyfin.authHeaders() });
    const masterText = masterRes.ok ? await masterRes.text() : '';
    const mainRes = await fetch(mainUrl, { headers: deps.jellyfin.authHeaders() });
    if (!mainRes.ok) {
      if (isRemoteStrm && isFfmpegAvailable() && source.Path) {
        log.warn('Jellyfin DASH playlist failed for STRM, falling back to local ffmpeg DASH', {
          sessionId,
          status: mainRes.status,
        });
        await startLocalStrmDash();
        return;
      }
      sendHttpError(res, mainRes.status, 'Jellyfin HLS playlist failed');
      return;
    }
    const mainText = await mainRes.text();
    const codecs = extractMasterCodecs(masterText);
    const parsed = parseJellyfinHlsPlaylist(mainText, `${deps.jellyfin.baseUrl}/videos/${item.Id}`, deps.jellyfin.apiKey);

    if (!parsed.initUrl || parsed.segments.length === 0) {
      sendHttpError(res, 502, 'Empty Jellyfin fMP4 playlist');
      return;
    }

    const videoCodecStr =
      codecs.videoCodecStr ?? (transcodeVideo || videoCodec !== 'hevc' ? 'avc1.640028' : 'hvc1.1.6.L120.90');
    const audioCodecStr =
      codecs.audioCodecStr ??
      (transcodeAudio
        ? 'mp4a.40.2'
        : audioCodec === 'ac3'
          ? 'ac-3'
          : audioCodec === 'eac3'
            ? 'ec-3'
            : 'mp4a.40.2');

    // At a low bitrate Jellyfin makes the picture smaller than it was asked to.
    const size = (transcodeVideo && extractMasterSize(masterText)) || scaledSize(effectiveDecision, width, height);

    mpd = buildTimelineDashMpd({
      sessionId: assetId,
      durationMs,
      segments: parsed.segments,
      width: size.width,
      height: size.height,
      videoCodecStr,
      audioCodecStr,
      hasAudio: Boolean(audio),
      audioChannels: outChannels,
      audioSampleRate: transcodeAudio ? 48000 : audioSampleRate,
      videoBitrateBps: transcodeVideo
        ? videoBitrateBps
        : videoShare(source.Bitrate ?? 6_000_000, limitBps, audioBitrateBps),
      audioBitrateBps,
    });

    dashMgr.registerSession({
      sessionId: assetId,
      signature,
      deviceId,
      playSessionId,
      initUrl: parsed.initUrl,
      segments: parsed.segments,
      authHeaders: deps.jellyfin.authHeaders(),
      mpd,
      onStop: () => deps.jellyfin.stopActiveEncoding(deviceId, playSessionId),
    });

    log.info('Started Jellyfin fMP4 split-DASH session', {
      sessionId,
      title: item.Name,
      burnSub,
      transcodeVideo,
      transcodeAudio,
      segments: parsed.segments.length,
      videoCodecStr,
      audioCodecStr,
    });
  } catch (err) {
    log.warn('Failed to start Jellyfin fMP4 DASH session', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    sendHttpError(res, 502, 'Failed to start DASH stream');
    return;
  }

  deps.activeSessions.set(sessionId, {
    sessionId,
    ratingKey,
    jellyfinId: item.Id,
    title: item.Name,
    clientId: ctx.clientId,
    product: ctx.product || 'Plex',
    platform: ctx.platform || 'Unknown',
    state: 'playing',
    positionMs: 0,
    durationMs,
    updatedAt: Date.now(),
    mode: 'dash',
  });

  const buf = Buffer.from(mpd, 'utf8');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'no-cache');
  res.end(buf);
}

export async function handleTranscodeSessionAsset(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  assetToken: string,
  restPath: string,
): Promise<void> {
  // No legitimate asset path needs percent-encoding, so refusing "%" covers every encoded separator.
  if (/[%\\]/.test(restPath) || restPath.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    sendHttpError(res, 404);
    return;
  }
  const grant = assetGrants.get(assetToken);
  if (!grant) {
    sendHttpError(res, 404, 'Transcode session not found');
    return;
  }
  grant.lastAccess = Date.now();
  // The playback managers know the session by its token.
  const sessionId = grant.token;

  // 0a. Live streaming remuxed DASH assets
  if (restPath.startsWith('live/')) {
    const filename = restPath.slice(5);
    await getLiveRemuxManager(deps.config.transcodeDir).serveAsset(req, res, sessionId, filename);
    return;
  }

  // 0a2. Local VOD ffmpeg HLS assets (STRM)
  if (restPath.startsWith('localhls/')) {
    const filename = restPath.slice(9);
    await getLocalHlsManager(deps.config.transcodeDir).serveAsset(req, res, sessionId, filename);
    return;
  }

  // 0b. Bilibili Range-proxied DASH track assets
  if (restPath === 'bili-video.m4s' || restPath === 'bili-audio.m4s') {
    const track = restPath === 'bili-video.m4s' ? 'video' : 'audio';
    await getBilibiliDashManager().proxyTrackAsset(req, res, sessionId, track, deps.bilibili.getMediaHeaders());
    return;
  }

  const localDash = getLocalDashManager(deps.config.transcodeDir);
  const dashMgr = getJellyfinDashManager();

  // 1. Split-track DASH init header (local STRM DashManager or Jellyfin fMP4)
  const dashHeaderMatch = restPath.match(/^(\d+)\/header$/);
  if (dashHeaderMatch) {
    const repId = dashHeaderMatch[1];
    if (localDash.hasSession(sessionId)) {
      const filePath = await localDash.waitForInit(sessionId, repId);
      if (!filePath) {
        sendHttpError(res, 404, 'DASH header not ready');
        return;
      }
      if (req.method === 'HEAD') {
        const stat = fs.statSync(filePath);
        res.statusCode = 200;
        res.setHeader('Content-Type', repId === '1' ? 'audio/mp4' : 'video/mp4');
        res.setHeader('Content-Length', stat.size);
        res.end();
        return;
      }
      serveLocalFile(res, filePath, repId === '1' ? 'audio/mp4' : 'video/mp4');
      return;
    }
    try {
      const buf = await dashMgr.getInitBuffer(sessionId, repId);
      if (!buf || buf.length === 0) {
        sendHttpError(res, 404, 'DASH header not ready');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', repId === '1' ? 'audio/mp4' : 'video/mp4');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.end(buf);
      return;
    } catch (err) {
      log.warn('DASH init error', { sessionId, repId, err: err instanceof Error ? err.message : String(err) });
      sendHttpError(res, 502, 'DASH init failed');
      return;
    }
  }

  // 2. Split-track DASH media segment (local STRM DashManager or Jellyfin fMP4)
  const dashSegMatch = restPath.match(/^(\d+)\/(\d+)\.m4s$/);
  if (dashSegMatch) {
    const [, repId, segStr] = dashSegMatch;
    const segNum = Number.parseInt(segStr, 10);
    if (localDash.hasSession(sessionId)) {
      const filePath = await localDash.waitForSegment(sessionId, repId, segNum);
      if (!filePath) {
        sendHttpError(res, 404, 'DASH segment not ready');
        return;
      }
      if (req.method === 'HEAD') {
        const stat = fs.statSync(filePath);
        res.statusCode = 200;
        res.setHeader('Content-Type', repId === '1' ? 'audio/mp4' : 'video/mp4');
        res.setHeader('Content-Length', stat.size);
        res.end();
        return;
      }
      serveLocalFile(res, filePath, repId === '1' ? 'audio/mp4' : 'video/mp4');
      return;
    }
    try {
      const buf = await dashMgr.getSegmentBuffer(sessionId, repId, segNum);
      if (!buf || buf.length === 0) {
        sendHttpError(res, 404, 'DASH segment not ready');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', repId === '1' ? 'audio/mp4' : 'video/mp4');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.end(buf);
      return;
    } catch (err) {
      log.warn('DASH segment error', {
        sessionId,
        repId,
        segNum,
        err: err instanceof Error ? err.message : String(err),
      });
      sendHttpError(res, 502, 'DASH segment failed');
      return;
    }
  }

  // 2. HLS proxy (main.m3u8, hls1/main/0.mp4, etc.)
  const hls = hlsSessions.get(sessionId);
  if (!hls || !HLS_ASSET_PATHS.some((pattern) => pattern.test(restPath))) {
    sendHttpError(res, 404, 'Transcode session not found');
    return;
  }
  const query = canonicalAssetQuery(ctx.url.searchParams);
  const given = Buffer.from(ctx.url.searchParams.get(SIGNATURE_PARAM) ?? '');
  const expected = Buffer.from(signHlsAsset(sessionId, restPath, query));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    sendHttpError(res, 404, 'Transcode asset not found');
    return;
  }
  hls.lastAccess = Date.now();

  const safeRest = restPath;
  const qs = new URLSearchParams(query);
  qs.set('api_key', hls.apiKey);
  const upstreamUrl = `${hls.upstreamBaseUrl}/${safeRest}?${qs.toString()}`;

  try {
    const upstream = await fetch(upstreamUrl, { headers: deps.jellyfin.authHeaders() });
    if (!upstream.ok) {
      sendHttpError(res, upstream.status, 'Upstream HLS asset failed');
      return;
    }
    if (safeRest.endsWith('.m3u8')) {
      const text = await upstream.text();
      const subDir = safeRest.includes('/') ? safeRest.slice(0, safeRest.lastIndexOf('/') + 1) : '';
      const rewritten = rewriteHlsPlaylist(text, sessionId, subDir, hlsUrlSigner(sessionId));
      const buf = Buffer.from(rewritten, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
      return;
    }
    const ct = upstream.headers.get('content-type') ?? (safeRest.endsWith('.ts') ? 'video/mp2t' : 'video/mp4');
    res.statusCode = 200;
    res.setHeader('Content-Type', ct);
    const cl = upstream.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    pipeWebStream(res, upstream.body);
  } catch (err) {
    log.debug('HLS asset proxy error', { sessionId, safeRest, err: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent) sendHttpError(res, 502);
  }
}

async function proxySimpleAsset(
  res: ServerResponse,
  url: string,
  headers: Record<string, string>,
  fallbackContentType: string,
): Promise<void> {
  try {
    const upstream = await fetch(url, { headers });
    if (!upstream.ok) {
      sendHttpError(res, upstream.status);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', upstream.headers.get('content-type') ?? fallbackContentType);
    const cl = upstream.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    pipeWebStream(res, upstream.body);
  } catch {
    if (!res.headersSent) sendHttpError(res, 502);
  }
}

function serveLocalFile(res: ServerResponse, filePath: string, contentType: string): void {
  const stat = fs.statSync(filePath);
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', 'public, max-age=60');
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  stream.pipe(res);
}

function collectTranscodeSessionIds(ctx: PlexRequestContext): string[] {
  const ids = new Set<string>();
  for (const raw of [ctx.url.searchParams.get('session') ?? '', ctx.sessionId || '']) {
    const trimmed = raw.trim();
    if (trimmed) ids.add(sanitizeSessionId(trimmed));
  }
  return Array.from(ids);
}

export function handleTranscodePing(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  _deps: PlexDeps,
): void {
  for (const clientSessionId of collectTranscodeSessionIds(ctx)) {
    const grant = assetGrants.get(assetTokensBySession.get(clientSessionId) ?? '');
    if (!grant) continue;
    grant.lastAccess = Date.now();
    const sessionId = grant.token;
    getJellyfinDashManager().touch(sessionId);
    getBilibiliDashManager().touch(sessionId);
    getLiveRemuxManager().touch(sessionId);
    getLocalDashManager().touch(sessionId);
    getLocalHlsManager().touch(sessionId);
    const hls = hlsSessions.get(sessionId);
    if (hls) hls.lastAccess = Date.now();
  }
  sendEmptyOk(req, res);
}

export async function handleTranscodeStop(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  for (const sessionId of collectTranscodeSessionIds(ctx)) {
    const token = assetTokensBySession.get(sessionId);
    if (token) await revokeAssetToken(token);
    deps.activeSessions.delete(sessionId);
  }
  sendEmptyOk(req, res);
}

export async function handleStreamSubtitle(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  streamIdStr: string,
): Promise<void> {
  const parsed = parseStreamId(streamIdStr);
  if (!parsed) {
    sendHttpError(res, 404, 'Invalid stream ID');
    return;
  }
  const jfId = deps.store.getJellyfinId(parsed.ratingKey);
  if (!jfId) {
    sendHttpError(res, 404, 'Item not found');
    return;
  }
  const ext: SoftSubtitleFormat = normalizeSoftSubtitleFormat(ctx.url.searchParams.get('format')) ?? 'srt';
  if (isBiliId(jfId)) {
    const biliParsed = parseBiliId(jfId);
    if (!biliParsed) {
      sendHttpError(res, 404, 'Invalid Bilibili subtitle item');
      return;
    }
    try {
      const detail = await deps.bilibili.getVideoDetail(biliParsed.bvid);
      const cid = biliParsed.kind === 'page' ? biliParsed.cid : detail.cid || detail.pages[0]?.cid || 0;
      const trackIdx = Math.max(0, parsed.streamIndex - 10);
      const cues = await deps.bilibili.fetchSubtitleCues(biliParsed.bvid, cid, trackIdx);
      const content = convertBiliSubtitle(cues, ext);
      const buf = Buffer.from(content, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', subtitleContentType(ext));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
    } catch (err) {
      log.warn('Bilibili subtitle fetch failed', { streamIdStr, err: err instanceof Error ? err.message : String(err) });
      sendHttpError(res, 502, 'Bilibili subtitle fetch failed');
    }
    return;
  }
  const subUrl = deps.jellyfin.buildUrl(`/Videos/${jfId}/${jfId}/Subtitles/${parsed.streamIndex}/Stream.${ext}`);
  try {
    const upstream = await fetch(subUrl, { headers: deps.jellyfin.authHeaders() });
    if (!upstream.ok) {
      sendHttpError(res, upstream.status);
      return;
    }
    const rawText = await readSubtitleText(upstream);
    if (rawText === undefined) {
      sendHttpError(res, 502, 'Subtitle too large');
      return;
    }
    const cleaned = cleanSubtitleText(rawText, ext);
    const buf = Buffer.from(cleaned, 'utf8');
    log.info('Serving subtitle', {
      streamId: streamIdStr,
      format: ext,
      client: ctx.product || ctx.platform || undefined,
      bytes: buf.length,
    });
    res.statusCode = 200;
    res.setHeader('Content-Type', subtitleContentType(ext));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch {
    sendHttpError(res, 502, 'Subtitle proxy failed');
  }
}

export async function handleTranscodeSubtitles(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  let stored: StoredPlayDecision | undefined;
  for (const sid of collectTranscodeSessionIds(ctx)) {
    const hit = sessionDecisions.get(sid);
    if (hit) {
      stored = hit;
      break;
    }
  }
  const pathParam = ctx.url.searchParams.get('path') ?? ctx.url.searchParams.get('key') ?? '';
  const rawRatingKey = parseRatingKeyFromPlayPath(pathParam) ?? stored?.ratingKey ?? null;
  if (!stored && rawRatingKey) {
    stored = sessionDecisions.get(`${ctx.clientId}:${rawRatingKey}`);
  }
  const clientKind = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName);
  const queryFormatRaw = ctx.url.searchParams.get('format');
  const reqProfileFormat = parseSubtitleProfileFormat(ctx.profileExtra);
  const ext = resolveTranscodeSubtitleFormat({
    queryFormat: queryFormatRaw,
    profileExtra: ctx.profileExtra,
    sessionProfileFormat: stored?.subtitleProfileFormat,
    clientKind,
  });

  const rawItemId = rawRatingKey ? deps.store.getJellyfinId(rawRatingKey) : undefined;
  if (rawRatingKey && rawItemId && isBiliId(rawItemId)) {
    const biliParsed = parseBiliId(rawItemId);
    if (!biliParsed) {
      sendHttpError(res, 404);
      return;
    }
    const idxRaw = ctx.url.searchParams.get('subtitleStreamID') ?? '';
    const parsedSub = parseStreamId(idxRaw);
    const sel = deps.store.getTrackSelection(rawRatingKey);
    const idx = parsedSub ? parsedSub.streamIndex : sel.subtitleStreamIndex ?? 10;
    if (idx < 0) {
      sendHttpError(res, 404, 'No subtitle stream selected');
      return;
    }
    try {
      const detail = await deps.bilibili.getVideoDetail(biliParsed.bvid);
      const cid = biliParsed.kind === 'page' ? biliParsed.cid : detail.cid || detail.pages[0]?.cid || 0;
      const trackIdx = Math.max(0, idx - 10);
      const cues = await deps.bilibili.fetchSubtitleCues(biliParsed.bvid, cid, trackIdx);
      const buf = Buffer.from(convertBiliSubtitle(cues, ext), 'utf8');
      log.info('Serving subtitle', {
        ratingKey: rawRatingKey,
        pathname: ctx.url.pathname,
        streamIndex: idx,
        queryFormat: queryFormatRaw || undefined,
        profileFormat: reqProfileFormat || stored?.subtitleProfileFormat || undefined,
        format: ext,
        client: ctx.product || ctx.platform || undefined,
        bytes: buf.length,
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', subtitleContentType(ext));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
    } catch {
      sendHttpError(res, 502, 'Bilibili subtitle transcode failed');
    }
    return;
  }

  let ratingKey: string;
  let itemId: string;
  let sourceId: string;
  if (pathParam) {
    const resolved = await resolvePlayItem(ctx, deps);
    if (resolved) {
      ratingKey = resolved.ratingKey;
      itemId = resolved.item.Id;
      sourceId = resolved.source.Id ?? resolved.item.Id;
    } else if (stored) {
      ratingKey = stored.ratingKey;
      itemId = stored.itemId;
      sourceId = stored.mediaSourceId;
    } else {
      sendHttpError(res, 404);
      return;
    }
  } else if (stored) {
    ratingKey = stored.ratingKey;
    itemId = stored.itemId;
    sourceId = stored.mediaSourceId;
  } else {
    sendHttpError(res, 404);
    return;
  }

  if (!stored) {
    stored = sessionDecisions.get(`${ctx.clientId}:${ratingKey}`);
  }
  const finalExt = resolveTranscodeSubtitleFormat({
    queryFormat: queryFormatRaw,
    profileExtra: ctx.profileExtra,
    sessionProfileFormat: stored?.subtitleProfileFormat,
    clientKind,
  });

  const idxRaw = ctx.url.searchParams.get('subtitleStreamID') ?? '';
  const parsed = parseStreamId(idxRaw);
  const sel = deps.store.getTrackSelection(ratingKey);
  const idx = parsed ? parsed.streamIndex : (sel.subtitleStreamIndex ?? stored?.subtitleStreamIndex);
  if (idx === undefined || idx < 0) {
    sendHttpError(res, 404, 'No subtitle stream selected');
    return;
  }
  const subUrl = deps.jellyfin.buildUrl(
    `/Videos/${itemId}/${sourceId}/Subtitles/${idx}/Stream.${finalExt}`,
  );
  try {
    const upstream = await fetch(subUrl, { headers: deps.jellyfin.authHeaders() });
    if (!upstream.ok) {
      sendHttpError(res, upstream.status);
      return;
    }
    const rawText = await readSubtitleText(upstream);
    if (rawText === undefined) {
      sendHttpError(res, 502, 'Subtitle too large');
      return;
    }
    const cleaned = cleanSubtitleText(rawText, finalExt);
    const buf = Buffer.from(cleaned, 'utf8');
    log.info('Serving subtitle', {
      ratingKey,
      pathname: ctx.url.pathname,
      streamIndex: idx,
      queryFormat: queryFormatRaw || undefined,
      profileFormat: reqProfileFormat || stored?.subtitleProfileFormat || undefined,
      format: finalExt,
      client: ctx.product || ctx.platform || undefined,
      bytes: buf.length,
    });
    res.statusCode = 200;
    res.setHeader('Content-Type', subtitleContentType(finalExt));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch {
    sendHttpError(res, 502, 'Subtitle transcode proxy failed');
  }
}
