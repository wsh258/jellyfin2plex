import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createLogger } from '../../logger.js';
import { pipeToResponse } from '../../net/pipeToResponse.js';
import { safeDecodeURIComponent } from '../../net/requestTarget.js';
import type { JellyfinItem, JellyfinMediaSource } from '../../jellyfin/types.js';
import {
  internalSessionKey,
  isGrantStillValid,
  sessionNamespace,
  type AccessGrant,
  type PlexRequestContext,
} from '../auth.js';
import {
  estimateMediaSize,
  isImageSubtitleCodec,
  mapJellyfinItemToPlex,
  mapJellyfinStreamsToPlex,
  normalizeAudioCodec,
  normalizeContainer,
  normalizeSubtitleCodec,
  normalizeVideoCodec,
  parseStreamId,
  ticksToMs,
} from '../mapper.js';
import { buildSplitDashMpd, DashManager, isFfmpegAvailable, sanitizeSessionId } from '../playback/dashManager.js';
import { LocalHlsManager } from '../playback/localHlsManager.js';
import { sanitizeMediaOutput } from '../playback/mediaOutput.js';
import { classifyClient, decidePlayback, type ClientKind, type PlaybackDecision } from '../playback/decision.js';
import {
  buildTimelineDashMpd,
  extractMasterCodecs,
  JellyfinDashManager,
  parseJellyfinHlsPlaylist,
} from '../playback/jellyfinDash.js';
import {
  enrichStrmItemIfNeeded,
  invalidateDirectStrmUrl,
  isRemoteStrmSource,
  resolveDirectContentType,
  resolveDirectStrmUrl,
} from '../playback/strmProbe.js';
import { TranscodeLimitError, TranscodeSlots } from '../playback/transcodeSlots.js';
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
  itemId: string;
  /** What the request it was issued to was let in on. */
  access: AccessGrant;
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
  lastAccess: number;
}

// Generous because a paused player that sends no ping makes no requests at all, and an idle entry is
// cheap: its URLs are unguessable and signed.
const ASSET_IDLE_MS = 30 * 60 * 1000;
const DECISION_IDLE_MS = 6 * 60 * 60 * 1000;
const DECISION_MAX_ENTRIES = 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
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

const hlsSessions = new Map<string, HlsProxySession>();
const sessionDecisions = new Map<string, StoredPlayDecision>();
let sharedJellyfinDash: JellyfinDashManager | null = null;
let sharedLocalDash: DashManager | null = null;
let sharedLocalHls: LocalHlsManager | null = null;
const transcodeSlots = new TranscodeSlots();

export function getJellyfinDashManager(): JellyfinDashManager {
  if (!sharedJellyfinDash) {
    sharedJellyfinDash = new JellyfinDashManager();
  }
  return sharedJellyfinDash;
}

export function getLocalDashManager(transcodeDir?: string): DashManager {
  if (!sharedLocalDash) {
    sharedLocalDash = new DashManager(`${transcodeDir ?? '/tmp/jellyfin2plex-transcode'}/strm`, transcodeSlots);
  }
  return sharedLocalDash;
}

export function getLocalHlsManager(transcodeDir?: string): LocalHlsManager {
  if (!sharedLocalHls) {
    sharedLocalHls = new LocalHlsManager(`${transcodeDir ?? '/tmp/jellyfin2plex-transcode'}/localhls`, transcodeSlots);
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
  sharedLocalDash?.dispose();
  sharedLocalDash = null;
  sharedLocalHls?.dispose();
  sharedLocalHls = null;
  hlsSessions.clear();
  sessionDecisions.clear();
}

function sweepIdleState(): void {
  const now = Date.now();
  for (const [sessionId, hls] of hlsSessions) {
    if (now - hls.lastAccess > ASSET_IDLE_MS) {
      log.info('Stopping idle HLS session', { sessionId });
      hlsSessions.delete(sessionId);
      void hls.stopEncoding().catch(() => {});
    }
  }
  for (const [token, grant] of assetGrants) {
    if (now - grant.lastAccess > ASSET_IDLE_MS) {
      assetGrants.delete(token);
      if (assetTokensBySession.get(grant.sessionId) === token) assetTokensBySession.delete(grant.sessionId);
    }
  }
  for (const [key, stored] of sessionDecisions) {
    if (now - stored.lastAccess > DECISION_IDLE_MS) sessionDecisions.delete(key);
  }
}

function ensureSweeper(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweepIdleState, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

/**
 * Returns the session's asset token, replacing it when the session moves on to another item or grant, or
 * nothing if the request's access has been withdrawn since it was let in.
 */
function issueAssetToken(
  sessionId: string,
  itemId: string,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): string | undefined {
  const { access } = ctx;
  // Checked again because the caller has waited on Jellyfin, and a URL issued now would never be revoked.
  if (access === undefined || !isGrantStillValid(access, deps)) return undefined;
  ensureSweeper();
  const previous = assetTokensBySession.get(sessionId);
  const existing = previous ? assetGrants.get(previous) : undefined;
  if (existing && existing.itemId === itemId && existing.access === access) {
    existing.lastAccess = Date.now();
    return existing.token;
  }
  if (previous) assetGrants.delete(previous);
  const token = crypto.randomBytes(16).toString('hex');
  assetGrants.set(token, { token, sessionId, itemId, access, lastAccess: Date.now() });
  assetTokensBySession.set(sessionId, token);
  return token;
}

function storeDecision(key: string, stored: StoredPlayDecision): void {
  ensureSweeper();
  // Re-inserting keeps the Map ordered oldest first, which is what the size cap evicts.
  sessionDecisions.delete(key);
  sessionDecisions.set(key, stored);
  for (const oldest of sessionDecisions.keys()) {
    if (sessionDecisions.size <= DECISION_MAX_ENTRIES) break;
    sessionDecisions.delete(oldest);
  }
}

function getDecision(key: string): StoredPlayDecision | undefined {
  const stored = sessionDecisions.get(key);
  if (stored) stored.lastAccess = Date.now();
  return stored;
}

/** For finding a decision by client and item; the space keeps it apart from session keys. */
function clientItemKey(namespace: string, clientId: string, ratingKey: string): string {
  return `${namespace} ${clientId}:${ratingKey}`;
}

/** The query as it is signed and forwarded: no secrets, Plex client parameters or signature. */
function canonicalAssetQuery(params: URLSearchParams): string {
  const qs = new URLSearchParams(params);
  for (const key of Array.from(qs.keys())) {
    if (/^(?:api_?key|static|x-plex-.*)$/i.test(key) || key === SIGNATURE_PARAM) qs.delete(key);
  }
  return qs.toString();
}

function signHlsAsset(token: string, itemId: string, assetPath: string, query: string): string {
  return crypto
    .createHmac('sha256', urlSigningKey)
    .update([token, itemId, assetPath, query].join('\n'))
    .digest('base64url');
}

/** Appends a signature so that only the exact URLs handed out in a playlist can be fetched. */
function hlsUrlSigner(token: string, itemId: string): (assetPath: string, query: string) => string {
  return (assetPath, query) => {
    const canonical = canonicalAssetQuery(new URLSearchParams(query));
    const signature = `${SIGNATURE_PARAM}=${signHlsAsset(token, itemId, assetPath, canonical)}`;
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
  const decoded = safeDecodeURIComponent(rawPath);
  const m = decoded.match(/\/library\/metadata\/(\d+|[0-9a-f]{32})/i);
  if (m) return m[1];
  if (/^\d+$/.test(decoded) || /^[0-9a-f]{32}$/i.test(decoded)) return decoded;
  return null;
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
  pipeToResponse(Readable.fromWeb(webBody as WebReadableStream<Uint8Array>), res);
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

export async function handleDecision(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const namespace = sessionNamespace(ctx, deps);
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
  const maxBitrateRaw = ctx.url.searchParams.get('maxVideoBitrate') ?? ctx.url.searchParams.get('videoBitrate');
  const maxVideoBitrateKbps = maxBitrateRaw ? Number.parseInt(maxBitrateRaw, 10) || undefined : undefined;
  const clientKind = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName);

  const decision = decidePlayback({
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
  });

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
    lastAccess: Date.now(),
  };
  storeDecision(internalSessionKey(namespace, ctx.sessionId || `${ctx.clientId}-${ratingKey}`), stored);
  storeDecision(clientItemKey(namespace, ctx.clientId, ratingKey), stored);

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
  const namespace = sessionNamespace(ctx, deps);
  const jfId = deps.store.getJellyfinId(partId);
  if (!jfId) {
    sendHttpError(res, 404, 'Part not found');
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

    deps.activeSessions.set(internalSessionKey(namespace, `${ctx.clientId}:${partId}`), {
      sessionId: `${ctx.clientId}:${partId}`,
      owner: namespace,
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
      const reason = err instanceof Error ? err.message : String(err);
      // A fetch error may quote a signed .strm URL.
      log.warn('Direct stream error', { partId, err: sanitizeMediaOutput(reason) });
      sendHttpError(res, 502, 'Direct stream proxy error');
    }
  }
}

function sendBusy(res: ServerResponse): void {
  sendHttpError(res, 503, 'Too many transcodes running');
}

export async function handleStartHLS(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const namespace = sessionNamespace(ctx, deps);
  const resolved = await resolvePlayItem(ctx, deps);
  if (!resolved) {
    sendHttpError(res, 404, 'Media item not found');
    return;
  }
  const { ratingKey, item, source } = resolved;
  const sessionId = internalSessionKey(namespace, ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
  const clientSessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
  const deviceId = `j2p-${sanitizeSessionId(ctx.clientId)}`;
  const playSessionId = `j2p-${sessionId}`;
  const mediaSourceId = source.Id ?? item.Id;
  const assetToken = issueAssetToken(sessionId, item.Id, ctx, deps);
  if (!assetToken) {
    sendHttpError(res, 401);
    return;
  }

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

  const stored = getDecision(sessionId) ?? getDecision(clientItemKey(namespace, ctx.clientId, ratingKey));
  const effectiveDecision =
    stored && stored.ratingKey === ratingKey && stored.decision.targetProtocol === 'hls'
      ? stored.decision
      : decidePlayback({
          container,
          videoCodec,
          audioCodec,
          audioChannels,
          selectedSubtitleCodec: selectedSub ? normalizeSubtitleCodec(selectedSub.Codec) : undefined,
          selectedSubtitleIsExternal: Boolean(selectedSub?.IsExternal),
          directPlayRequested: ctx.url.searchParams.get('directPlay') !== '0',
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
        });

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
    const signature = `strm:hls:${assetToken}:${item.Id}:${transcodeVideo}:${transcodeAudio}:${audioIdx ?? -1}:${startSec}:${maxBitrateKbps ?? 0}`;
    const targetVideoCodec = transcodeVideo ? 'h264' : videoCodec;
    const targetAudioCodec = transcodeAudio ? 'aac' : audioCodec;
    const bandwidthBps = transcodeVideo
      ? Math.min(Math.max((maxBitrateKbps ?? 6000) * 1000, 1_500_000), 20_000_000)
      : source.Bitrate ?? 6_000_000;
    const mgr = getLocalHlsManager(deps.config.transcodeDir);
    transcodeSlots.max = deps.config.maxTranscodes;
    const launch = (inputUrl: string) =>
      mgr.startOrReuse({
        sessionId,
        owner: namespace,
        urlId: assetToken,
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
      if (firstErr instanceof TranscodeLimitError) throw firstErr;
      log.warn('Local STRM HLS first attempt failed, refreshing direct URL and retrying', {
        sessionId,
        err: firstErr instanceof Error ? firstErr.message : String(firstErr),
      });
      invalidateDirectStrmUrl(source.Path!);
      const refreshedUrl = await resolveDirectStrmUrl(source.Path!, source.RequiredHttpHeaders, true);
      master = await launch(refreshedUrl);
    }
    deps.activeSessions.set(sessionId, {
      sessionId: clientSessionId,
      owner: namespace,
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
      // Not to be got around by having Jellyfin transcode instead.
      if (err instanceof TranscodeLimitError) return sendBusy(res);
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
    VideoCodec: burnSub ? 'h264' : 'h264,hevc',
    AudioCodec: burnSub ? 'aac' : 'aac,ac3,eac3',
    SegmentContainer: 'mp4',
    MinSegments: 1,
    BreakOnNonKeyFrames: burnSub,
    TranscodingMaxAudioChannels: 6,
    VideoBitrate: (Number.parseInt(ctx.url.searchParams.get('videoBitrate') ?? '12000', 10) || 12000) * 1000,
    AudioBitrate: 384000,
  };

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
    hlsSessions.set(sessionId, {
      sessionId,
      jellyfinId: item.Id,
      mediaSourceId,
      deviceId,
      playSessionId,
      upstreamBaseUrl: `${deps.jellyfin.baseUrl}/videos/${item.Id}`,
      upstreamMasterUrl: masterUrl,
      apiKey: deps.jellyfin.apiKey,
      lastAccess: Date.now(),
      stopEncoding: () => deps.jellyfin.stopActiveEncoding(deviceId, playSessionId),
    });

    deps.activeSessions.set(sessionId, {
      sessionId: clientSessionId,
      owner: namespace,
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

    const rewritten = rewriteHlsPlaylist(masterText, assetToken, '', hlsUrlSigner(assetToken, item.Id));
    const buf = Buffer.from(rewritten, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-cache');
    res.end(buf);
  } catch (err) {
    if (err instanceof TranscodeLimitError) return sendBusy(res);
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
  const namespace = sessionNamespace(ctx, deps);
  const resolved = await resolvePlayItem(ctx, deps);
  if (!resolved) {
    sendHttpError(res, 404, 'Media item not found');
    return;
  }
  const { ratingKey, item, source } = resolved;
  const sessionId = internalSessionKey(namespace, ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
  const clientSessionId = sanitizeSessionId(ctx.sessionId || `${ctx.clientId}-${ratingKey}`);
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

  const stored = getDecision(sessionId) ?? getDecision(clientItemKey(namespace, ctx.clientId, ratingKey));
  const effectiveDecision =
    stored && stored.ratingKey === ratingKey
      ? stored.decision
      : decidePlayback({
          container,
          videoCodec,
          audioCodec,
          audioChannels,
          selectedSubtitleCodec: selectedSub ? normalizeSubtitleCodec(selectedSub.Codec) : undefined,
          selectedSubtitleIsExternal: Boolean(selectedSub?.IsExternal),
          directPlayRequested: ctx.url.searchParams.get('directPlay') !== '0',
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
        });

  const subIndex = stored?.subtitleStreamIndex ?? selectedSub?.Index;
  const audioIdx = stored?.audioStreamIndex ?? audio?.Index;
  const burnSub = Boolean(effectiveDecision.burnSubtitles && subIndex !== undefined && subIndex >= 0);
  const transcodeVideo = burnSub || effectiveDecision.videoDecision === 'transcode';
  const transcodeAudio = burnSub || effectiveDecision.audioDecision === 'transcode';
  const videoBitrateBps = Math.min(Math.max((maxBitrateKbps ?? 12000) * 1000, 1_500_000), 20_000_000);
  const isRemoteStrm = isRemoteStrmSource(source);
  const assetToken = issueAssetToken(sessionId, item.Id, ctx, deps);
  if (!assetToken) {
    sendHttpError(res, 401);
    return;
  }

  const startLocalStrmDash = async (): Promise<void> => {
    const directUrl = await resolveDirectStrmUrl(source.Path!, source.RequiredHttpHeaders);
    const startSec = Number.parseInt(ctx.url.searchParams.get('offset') ?? '0', 10) || 0;
    const localSig = `localdash:${item.Id}:${transcodeVideo}:${transcodeAudio}:${audioIdx ?? -1}:${startSec}:${videoBitrateBps}`;
    const segmentDurationSec = 6;
    const localDash = getLocalDashManager(deps.config.transcodeDir);
    transcodeSlots.max = deps.config.maxTranscodes;
    localDash.startSession({
      sessionId,
      owner: namespace,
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
      sessionId: assetToken,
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
      sessionId: clientSessionId,
      owner: namespace,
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
      // Not to be got around by having Jellyfin transcode instead.
      if (err instanceof TranscodeLimitError) return sendBusy(res);
      log.warn('Local STRM DASH start failed, falling back to Jellyfin', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // The cached MPD embeds the asset token, so a new token must not reuse it.
  const signature = `jfdash:${assetToken}:${item.Id}:${transcodeVideo}:${transcodeAudio}:${burnSub}:${audioIdx ?? -1}:${subIndex ?? -1}:${videoBitrateBps}`;

  const dashMgr = getJellyfinDashManager();
  const reusedMpd = dashMgr.getReusableSession(sessionId, signature);
  if (reusedMpd) {
    const buf = Buffer.from(reusedMpd, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-cache');
    res.end(buf);
    return;
  }

  const deviceId = `j2p-dash-${sessionId}`;
  const playSessionId = `j2p-dash-${sessionId}`;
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
    AudioBitrate: 384000,
  };
  if (audioIdx !== undefined) hlsParams.AudioStreamIndex = audioIdx;
  if (burnSub && subIndex !== undefined && subIndex >= 0) {
    hlsParams.SubtitleStreamIndex = subIndex;
    hlsParams.SubtitleMethod = 'Encode';
  }

  const masterUrl = deps.jellyfin.buildUrl(`/videos/${item.Id}/master.m3u8`, hlsParams, true);
  const mainUrl = deps.jellyfin.buildUrl(`/videos/${item.Id}/main.m3u8`, hlsParams, true);

  let mpd: string;
  try {
    const [masterRes, mainRes] = await Promise.all([
      fetch(masterUrl, { headers: deps.jellyfin.authHeaders() }),
      fetch(mainUrl, { headers: deps.jellyfin.authHeaders() }),
    ]);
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
    const masterText = masterRes.ok ? await masterRes.text() : '';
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

    mpd = buildTimelineDashMpd({
      sessionId: assetToken,
      durationMs,
      segments: parsed.segments,
      width,
      height,
      videoCodecStr,
      audioCodecStr,
      hasAudio: Boolean(audio),
      audioChannels: Math.min(audioChannels, 6),
      audioSampleRate: transcodeAudio ? 48000 : audioSampleRate,
      videoBitrateBps: transcodeVideo ? videoBitrateBps : source.Bitrate ?? 6_000_000,
      audioBitrateBps: transcodeAudio ? 256_000 : audio?.BitRate ?? 192_000,
    });

    dashMgr.registerSession({
      sessionId,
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
    if (err instanceof TranscodeLimitError) return sendBusy(res);
    log.warn('Failed to start Jellyfin fMP4 DASH session', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    sendHttpError(res, 502, 'Failed to start DASH stream');
    return;
  }

  deps.activeSessions.set(sessionId, {
    sessionId: clientSessionId,
    owner: namespace,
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
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendHttpError(res, 405);
    return;
  }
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
  if (!isGrantStillValid(grant.access, deps)) {
    // Its token has been revoked, or the server has been claimed. Untouched from now on, the transcode itself expires when idle.
    assetGrants.delete(assetToken);
    if (assetTokensBySession.get(grant.sessionId) === assetToken) assetTokensBySession.delete(grant.sessionId);
    sendHttpError(res, 404, 'Transcode session not found');
    return;
  }
  grant.lastAccess = Date.now();
  const { sessionId } = grant;

  // 0a2. Local VOD ffmpeg HLS assets (STRM)
  if (restPath.startsWith('localhls/')) {
    const filename = restPath.slice(9);
    await getLocalHlsManager(deps.config.transcodeDir).serveAsset(req, res, sessionId, filename);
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
  if (!hls || hls.jellyfinId !== grant.itemId || !HLS_ASSET_PATHS.some((pattern) => pattern.test(restPath))) {
    sendHttpError(res, 404, 'Transcode session not found');
    return;
  }
  const query = canonicalAssetQuery(ctx.url.searchParams);
  const given = Buffer.from(ctx.url.searchParams.get(SIGNATURE_PARAM) ?? '');
  const expected = Buffer.from(signHlsAsset(assetToken, hls.jellyfinId, restPath, query));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    sendHttpError(res, 404, 'Transcode asset not found');
    return;
  }
  hls.lastAccess = Date.now();

  const qs = new URLSearchParams(query);
  qs.set('api_key', hls.apiKey);
  const upstreamUrl = `${hls.upstreamBaseUrl}/${restPath}?${qs.toString()}`;

  try {
    const upstream = await fetch(upstreamUrl, { headers: deps.jellyfin.authHeaders() });
    if (!upstream.ok) {
      sendHttpError(res, upstream.status, 'Upstream HLS asset failed');
      return;
    }
    if (restPath.endsWith('.m3u8')) {
      const text = await upstream.text();
      const subDir = restPath.includes('/') ? restPath.slice(0, restPath.lastIndexOf('/') + 1) : '';
      const rewritten = rewriteHlsPlaylist(text, assetToken, subDir, hlsUrlSigner(assetToken, hls.jellyfinId));
      const buf = Buffer.from(rewritten, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
      return;
    }
    const ct = upstream.headers.get('content-type') ?? (restPath.endsWith('.ts') ? 'video/mp2t' : 'video/mp4');
    res.statusCode = 200;
    res.setHeader('Content-Type', ct);
    const cl = upstream.headers.get('content-length');
    if (cl) res.setHeader('Content-Length', cl);
    pipeWebStream(res, upstream.body);
  } catch (err) {
    log.debug('HLS asset proxy error', { sessionId, restPath, err: err instanceof Error ? err.message : String(err) });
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
  pipeToResponse(fs.createReadStream(filePath), res);
}

function collectTranscodeSessionKeys(ctx: PlexRequestContext, deps: PlexDeps): string[] {
  const namespace = sessionNamespace(ctx, deps);
  const ids = new Set<string>();
  for (const raw of [ctx.url.searchParams.get('session') ?? '', ctx.sessionId || '']) {
    const trimmed = raw.trim();
    if (trimmed) ids.add(internalSessionKey(namespace, trimmed));
  }
  return Array.from(ids);
}

export function handleTranscodePing(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): void {
  for (const sessionId of collectTranscodeSessionKeys(ctx, deps)) {
    getJellyfinDashManager().touch(sessionId);
    getLocalDashManager().touch(sessionId);
    getLocalHlsManager().touch(sessionId);
    const hls = hlsSessions.get(sessionId);
    if (hls) hls.lastAccess = Date.now();
    const grant = assetGrants.get(assetTokensBySession.get(sessionId) ?? '');
    if (grant) grant.lastAccess = Date.now();
    getDecision(sessionId);
  }
  sendEmptyOk(req, res);
}

export async function handleTranscodeStop(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  for (const sessionId of collectTranscodeSessionKeys(ctx, deps)) {
    getJellyfinDashManager().stopSession(sessionId);
    getLocalDashManager().stopSession(sessionId);
    getLocalHlsManager().stopSession(sessionId);
    const hls = hlsSessions.get(sessionId);
    if (hls) {
      hlsSessions.delete(sessionId);
      await hls.stopEncoding();
    }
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
  if (!jfId || !(await deps.jellyfin.canAccess(jfId))) {
    sendHttpError(res, 404, 'Item not found');
    return;
  }
  const ext: SoftSubtitleFormat = normalizeSoftSubtitleFormat(ctx.url.searchParams.get('format')) ?? 'srt';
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
  const namespace = sessionNamespace(ctx, deps);
  let stored: StoredPlayDecision | undefined;
  for (const sid of collectTranscodeSessionKeys(ctx, deps)) {
    const hit = getDecision(sid);
    if (hit) {
      stored = hit;
      break;
    }
  }
  const pathParam = ctx.url.searchParams.get('path') ?? ctx.url.searchParams.get('key') ?? '';
  const rawRatingKey = parseRatingKeyFromPlayPath(pathParam) ?? stored?.ratingKey ?? null;
  if (!stored && rawRatingKey) {
    stored = getDecision(clientItemKey(namespace, ctx.clientId, rawRatingKey));
  }
  const clientKind = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName);
  const queryFormatRaw = ctx.url.searchParams.get('format');
  const reqProfileFormat = parseSubtitleProfileFormat(ctx.profileExtra);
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
    stored = getDecision(clientItemKey(namespace, ctx.clientId, ratingKey));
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
