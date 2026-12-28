import { createLogger } from '../../logger.js';
import { splitFmp4Init, splitFmp4Segment } from './fmp4Split.js';

const log = createLogger('jellyfin-dash');

export interface ParsedHlsSegment {
  index: number;
  durationSec: number;
  url: string;
}

export interface ParsedHlsPlaylist {
  initUrl: string;
  segments: ParsedHlsSegment[];
}

export function sanitizeSessionId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 64) || `s${Date.now()}`;
}

export function formatIsoDuration(durationMs: number): string {
  const totalSec = Math.max(1, durationMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const secs = (totalSec % 60).toFixed(3);
  return `PT${hours}H${minutes}M${secs}S`;
}

export function extractMasterCodecs(masterM3u8: string): { videoCodecStr?: string; audioCodecStr?: string } {
  const m = masterM3u8.match(/CODECS="([^"]+)"/i);
  if (!m) return {};
  const parts = m[1].split(',').map((p) => p.trim()).filter(Boolean);
  let videoCodecStr: string | undefined;
  let audioCodecStr: string | undefined;
  for (const p of parts) {
    if (/^(avc1|avc3|hvc1|hev1|vp09|av01)/i.test(p)) {
      videoCodecStr = p;
    } else if (/^(mp4a|ac-3|ec-3|opus|flac|mp3)/i.test(p)) {
      audioCodecStr = p;
    }
  }
  return { videoCodecStr, audioCodecStr };
}

function resolveJellyfinAssetUrl(rawUri: string, baseVideoUrl: string, apiKey: string): string {
  const full = /^https?:\/\//i.test(rawUri)
    ? new URL(rawUri)
    : new URL(`${baseVideoUrl.replace(/\/+$/, '')}/${rawUri.replace(/^\/+/, '')}`);
  if (apiKey && !full.searchParams.has('api_key')) {
    full.searchParams.set('api_key', apiKey);
  }
  return full.toString();
}

export function parseJellyfinHlsPlaylist(mainM3u8: string, baseVideoUrl: string, apiKey: string): ParsedHlsPlaylist {
  const lines = mainM3u8.split(/\r?\n/);
  let initUrl = '';
  const segments: ParsedHlsSegment[] = [];
  let pendingDuration = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m) {
        initUrl = resolveJellyfinAssetUrl(m[1], baseVideoUrl, apiKey);
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice(8).split(',')[0].trim();
      pendingDuration = Number.parseFloat(durStr) || 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDuration > 0 || line.includes('.mp4')) {
      segments.push({
        index: segments.length,
        durationSec: pendingDuration > 0 ? pendingDuration : 6,
        url: resolveJellyfinAssetUrl(line, baseVideoUrl, apiKey),
      });
      pendingDuration = 0;
    }
  }

  return { initUrl, segments };
}

export function buildTimelineDashMpd(params: {
  sessionId: string;
  durationMs: number;
  segments: Array<{ durationSec: number }>;
  width: number;
  height: number;
  videoCodecStr: string;
  audioCodecStr: string;
  hasAudio: boolean;
  audioChannels: number;
  audioSampleRate: number;
  videoBitrateBps: number;
  audioBitrateBps: number;
}): string {
  const timescale = 1_000_000;
  const durTicksList = params.segments.map((s) => Math.max(1, Math.round(s.durationSec * timescale)));
  const maxDurSec = Math.ceil(Math.max(...params.segments.map((s) => s.durationSec), 3)) + 2;

  // Run-length encode identical segment durations into <S t="0" d="..." r="..."/>
  const sElements: string[] = [];
  let i = 0;
  while (i < durTicksList.length) {
    const d = durTicksList[i];
    let repeat = 0;
    while (i + repeat + 1 < durTicksList.length && durTicksList[i + repeat + 1] === d) {
      repeat++;
    }
    const attrs = i === 0 ? `t="0" d="${d}"` : `d="${d}"`;
    sElements.push(repeat > 0 ? `<S ${attrs} r="${repeat}" />` : `<S ${attrs} />`);
    i += repeat + 1;
  }

  const timelineXml = `<SegmentTimeline>\n\t\t\t\t\t${sElements.join('\n\t\t\t\t\t')}\n\t\t\t\t</SegmentTimeline>`;
  const dur = formatIsoDuration(params.durationMs);

  const audioSet = params.hasAudio
    ? `\n\t\t<AdaptationSet id="1" contentType="audio" segmentAlignment="true">
\t\t\t<SegmentTemplate timescale="${timescale}" initialization="session/${params.sessionId}/$RepresentationID$/header" media="session/${params.sessionId}/$RepresentationID$/$Number$.m4s" startNumber="0">
\t\t\t\t${timelineXml}
\t\t\t</SegmentTemplate>
\t\t\t<Representation id="1" mimeType="audio/mp4" codecs="${params.audioCodecStr}" bandwidth="${params.audioBitrateBps}" audioSamplingRate="${params.audioSampleRate}">
\t\t\t\t<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${params.audioChannels}" />
\t\t\t</Representation>
\t\t</AdaptationSet>`
    : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="${dur}"
	maxSegmentDuration="PT${maxDurSec}S"
	minBufferTime="PT4S">
	<Period start="PT0S" id="0" duration="${dur}">
		<AdaptationSet id="0" contentType="video" segmentAlignment="true">
			<SegmentTemplate timescale="${timescale}" initialization="session/${params.sessionId}/$RepresentationID$/header" media="session/${params.sessionId}/$RepresentationID$/$Number$.m4s" startNumber="0">
				${timelineXml}
			</SegmentTemplate>
			<Representation id="0" mimeType="video/mp4" codecs="${params.videoCodecStr}" bandwidth="${params.videoBitrateBps}" width="${params.width}" height="${params.height}" />
		</AdaptationSet>${audioSet}
	</Period>
</MPD>
`;
}

interface CachedRawSegment {
  buffer: Buffer;
  fetchedAt: number;
}

export interface JellyfinDashSessionConfig {
  sessionId: string;
  signature: string;
  deviceId: string;
  playSessionId: string;
  initUrl: string;
  segments: ParsedHlsSegment[];
  authHeaders: Record<string, string>;
  mpd: string;
  onStop?: () => Promise<void> | void;
}

interface JellyfinDashSession {
  cfg: JellyfinDashSessionConfig;
  initPromise: Promise<{ videoInit: Buffer; videoTrackId: number; audioInit: Buffer | null; audioTrackId: number }> | null;
  initResult: { videoInit: Buffer; videoTrackId: number; audioInit: Buffer | null; audioTrackId: number } | null;
  inFlightSegments: Map<number, Promise<Buffer>>;
  segmentCache: Map<number, CachedRawSegment>;
  lastAccess: number;
}

const SESSION_IDLE_MS = 3 * 60 * 1000;
const SEGMENT_CACHE_MAX = 8;
const SEGMENT_CACHE_TTL_MS = 45_000;

export class JellyfinDashManager {
  private readonly sessions = new Map<string, JellyfinDashSession>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.cleanupTimer = setInterval(() => this.cleanupIdle(), 30_000);
    this.cleanupTimer.unref?.();
  }

  getReusableSession(sessionId: string, signature: string): string | null {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (s && s.cfg.signature === signature) {
      s.lastAccess = Date.now();
      return s.cfg.mpd;
    }
    return null;
  }

  registerSession(cfg: JellyfinDashSessionConfig): void {
    const id = sanitizeSessionId(cfg.sessionId);
    const prev = this.sessions.get(id);
    if (prev && prev.cfg.signature !== cfg.signature) {
      this.stopSession(id);
    }
    this.sessions.set(id, {
      cfg: { ...cfg, sessionId: id },
      initPromise: null,
      initResult: null,
      inFlightSegments: new Map(),
      segmentCache: new Map(),
      lastAccess: Date.now(),
    });
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sanitizeSessionId(sessionId));
  }

  touch(sessionId: string): void {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (s) s.lastAccess = Date.now();
  }

  private async ensureInit(session: JellyfinDashSession) {
    if (session.initResult) return session.initResult;
    if (session.initPromise) return session.initPromise;

    session.initPromise = (async () => {
      const res = await fetch(session.cfg.initUrl, { headers: session.cfg.authHeaders });
      if (!res.ok) {
        throw new Error(`Jellyfin fMP4 init failed: HTTP ${res.status}`);
      }
      const raw = Buffer.from(await res.arrayBuffer());
      const video = splitFmp4Init(raw, 'vide');
      if (!video) {
        throw new Error('Failed to extract video track from Jellyfin fMP4 init');
      }
      const audio = splitFmp4Init(raw, 'soun');
      const result = {
        videoInit: video.buffer,
        videoTrackId: video.trackId,
        audioInit: audio?.buffer ?? null,
        audioTrackId: audio?.trackId ?? 0,
      };
      session.initResult = result;
      return result;
    })().finally(() => {
      session.initPromise = null;
    });

    return session.initPromise;
  }

  private async fetchRawSegment(session: JellyfinDashSession, segNum: number): Promise<Buffer> {
    const cached = session.segmentCache.get(segNum);
    if (cached && Date.now() - cached.fetchedAt < SEGMENT_CACHE_TTL_MS) {
      // Refresh LRU order
      session.segmentCache.delete(segNum);
      session.segmentCache.set(segNum, cached);
      return cached.buffer;
    }

    const inFlight = session.inFlightSegments.get(segNum);
    if (inFlight) return inFlight;

    const segMeta = session.cfg.segments[segNum];
    if (!segMeta) {
      throw new Error(`Segment ${segNum} out of range`);
    }

    const p = (async () => {
      const res = await fetch(segMeta.url, { headers: session.cfg.authHeaders });
      if (!res.ok) {
        throw new Error(`Jellyfin fMP4 segment ${segNum} failed: HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) {
        throw new Error(`Jellyfin fMP4 segment ${segNum} returned 0 bytes`);
      }
      session.segmentCache.set(segNum, { buffer: buf, fetchedAt: Date.now() });
      while (session.segmentCache.size > SEGMENT_CACHE_MAX) {
        const oldest = session.segmentCache.keys().next().value;
        if (oldest === undefined) break;
        session.segmentCache.delete(oldest);
      }
      return buf;
    })().finally(() => {
      session.inFlightSegments.delete(segNum);
    });

    session.inFlightSegments.set(segNum, p);
    return p;
  }

  async getInitBuffer(sessionId: string, repId: string): Promise<Buffer | null> {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (!s) return null;
    s.lastAccess = Date.now();
    const init = await this.ensureInit(s);
    if (repId === '1') return init.audioInit;
    return init.videoInit;
  }

  async getSegmentBuffer(sessionId: string, repId: string, segNum: number): Promise<Buffer | null> {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (!s) return null;
    s.lastAccess = Date.now();
    const init = await this.ensureInit(s);
    const wantTrackId = repId === '1' ? init.audioTrackId : init.videoTrackId;
    if (!wantTrackId) return null;
    const raw = await this.fetchRawSegment(s, segNum);
    const split = splitFmp4Segment(raw, wantTrackId);
    return split.length > 0 ? split : null;
  }

  stopSession(sessionId: string): void {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.cfg.onStop) {
      void Promise.resolve(s.cfg.onStop()).catch(() => {});
    }
  }

  private cleanupIdle(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now - s.lastAccess > SESSION_IDLE_MS) {
        log.info('Stopping idle Jellyfin DASH session', { sessionId: id });
        this.stopSession(id);
      }
    }
  }

  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const id of Array.from(this.sessions.keys())) {
      this.stopSession(id);
    }
  }
}
