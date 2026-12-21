import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { createLogger } from '../logger.js';
import { formatIsoDuration, sanitizeSessionId } from '../plex/playback/dashManager.js';
import { sendHttpError } from '../plex/serializer.js';
import { LIVE_SYNTHETIC_DURATION_MS } from './mapper.js';
import type { LiveStreamCandidate } from './types.js';

const log = createLogger('live-remux');

const MAX_CONCURRENT_LIVE = 3;
const IDLE_TIMEOUT_MS = 45_000;
const START_TIMEOUT_MS = 15_000;
const ASSET_WAIT_TIMEOUT_MS = 15_000;
const SAFE_ASSET_RE = /^(?:index\.m3u8|(?:init|chunk)-[0-9a-zA-Z_-]+\.(?:m4s|mp4|ts))$/;
const FIRST_LOGGED_ASSETS = new Set(['init-0.m4s', 'init-1.m4s', 'chunk-0-1.m4s', 'chunk-0-2.m4s']);

export type LiveRemuxMode = 'dash' | 'hls';

interface LiveRemuxSession {
  sessionId: string;
  mode: LiveRemuxMode;
  signature: string;
  dir: string;
  manifestPath: string;
  proc: ChildProcess;
  lastAccess: number;
  exited: boolean;
  staticMpd?: string;
  loggedFirstAssets?: Set<string>;
}

export function buildLiveHlsMasterPlaylist(sessionId: string): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
    `/video/:/transcode/universal/session/${safeId}/live/index.m3u8`,
    '',
  ].join('\n');
}

export function rewriteLiveHlsPlaylist(raw: string, sessionId: string): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  const prefix = `/video/:/transcode/universal/session/${safeId}/live/`;
  return raw
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-MAP:')) {
          return line.replace(/URI="([^"]+)"/g, (_m, p1: string) => {
            const clean = p1.replace(/^\/+/, '');
            if (p1.startsWith('/video/:/transcode/universal/session/')) return `URI="${p1}"`;
            return `URI="${prefix}${clean}"`;
          });
        }
        return line;
      }
      if (trimmed.startsWith('/video/:/transcode/universal/session/')) return trimmed;
      const clean = trimmed.replace(/^\/+/, '');
      return `${prefix}${clean}`;
    })
    .join('\n');
}

function clampSegMs(val: number, fallback = 2000): number {
  if (!Number.isFinite(val) || val <= 0) return fallback;
  return Math.min(10_000, Math.max(1000, Math.round(val)));
}

function parseAdaptationSegMs(block: string, defaultTimescale: number): number {
  const tsMatch = block.match(/<SegmentTemplate[^>]*timescale="(\d+)"/);
  const dMatch = block.match(/<S\b[^>]*\bd="(\d+)"/);
  const timescale = tsMatch ? Number.parseInt(tsMatch[1], 10) : defaultTimescale;
  const d = dMatch ? Number.parseInt(dMatch[1], 10) : 0;
  if (timescale > 0 && d > 0) {
    return clampSegMs((d / timescale) * 1000);
  }
  return 2000;
}

export function buildStaticLiveDashMpdFromFfmpeg(
  rawFfmpegMpd: string,
  sessionId: string,
  durationMs = LIVE_SYNTHETIC_DURATION_MS,
): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  const dur = formatIsoDuration(durationMs);

  const videoBlock = rawFfmpegMpd.match(/<AdaptationSet[^>]*contentType="video"[^>]*>([\s\S]*?)<\/AdaptationSet>/)?.[1] ?? '';
  const videoCodecs = videoBlock.match(/codecs="([^"]+)"/)?.[1] ?? 'avc1.640028';
  const videoWidth = Number.parseInt(videoBlock.match(/\bwidth="(\d+)"/)?.[1] ?? '1920', 10) || 1920;
  const videoHeight = Number.parseInt(videoBlock.match(/\bheight="(\d+)"/)?.[1] ?? '1080', 10) || 1080;
  const videoBandwidth = Number.parseInt(videoBlock.match(/\bbandwidth="(\d+)"/)?.[1] ?? '6000000', 10) || 6_000_000;
  const videoSegMs = parseAdaptationSegMs(videoBlock, 16_000);

  const audioBlock = rawFfmpegMpd.match(/<AdaptationSet[^>]*contentType="audio"[^>]*>([\s\S]*?)<\/AdaptationSet>/)?.[1];
  let audioSegMs = videoSegMs;
  let audioSet = '';
  if (audioBlock) {
    const audioCodecs = audioBlock.match(/codecs="([^"]+)"/)?.[1] ?? 'mp4a.40.2';
    const audioBandwidth = Number.parseInt(audioBlock.match(/\bbandwidth="(\d+)"/)?.[1] ?? '192000', 10) || 192_000;
    const audioSampleRate = Number.parseInt(audioBlock.match(/audioSamplingRate="(\d+)"/)?.[1] ?? '48000', 10) || 48_000;
    const audioChannels =
      Number.parseInt(audioBlock.match(/<AudioChannelConfiguration[^>]*value="(\d+)"/)?.[1] ?? '2', 10) || 2;
    audioSegMs = parseAdaptationSegMs(audioBlock, 48_000);
    audioSet = `\n\t\t<AdaptationSet id="1" contentType="audio" segmentAlignment="true">
\t\t\t<SegmentTemplate timescale="1000" duration="${audioSegMs}" initialization="session/${safeId}/live/init-$RepresentationID$.m4s" media="session/${safeId}/live/chunk-$RepresentationID$-$Number$.m4s" startNumber="1" />
\t\t\t<Representation id="1" mimeType="audio/mp4" codecs="${audioCodecs}" bandwidth="${audioBandwidth}" audioSamplingRate="${audioSampleRate}">
\t\t\t\t<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${audioChannels}" />
\t\t\t</Representation>
\t\t</AdaptationSet>`;
  }

  const maxSegSec = Math.ceil(Math.max(videoSegMs, audioSegMs) / 1000) + 2;

  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="${dur}"
	maxSegmentDuration="PT${maxSegSec}S"
	minBufferTime="PT4S">
	<Period start="PT0S" id="0" duration="${dur}">
		<AdaptationSet id="0" contentType="video" segmentAlignment="true">
			<SegmentTemplate timescale="1000" duration="${videoSegMs}" initialization="session/${safeId}/live/init-$RepresentationID$.m4s" media="session/${safeId}/live/chunk-$RepresentationID$-$Number$.m4s" startNumber="1" />
			<Representation id="0" mimeType="video/mp4" codecs="${videoCodecs}" bandwidth="${videoBandwidth}" width="${videoWidth}" height="${videoHeight}" />
		</AdaptationSet>${audioSet}
	</Period>
</MPD>
`;
}

export function isDashMpdReady(raw: string): boolean {
  if (!raw.includes('<MPD')) return false;
  if (raw.includes('minimumUpdatePeriod="PT0S"') || raw.includes('suggestedPresentationDelay="PT0S"')) {
    return false;
  }
  const videoSet = raw.match(/<AdaptationSet[^>]*contentType="video"[^>]*>([\s\S]*?)<\/AdaptationSet>/);
  return Boolean(videoSet && videoSet[1].includes('<S '));
}

export function rewriteLiveDashMpd(mpd: string, sessionId: string): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  let out = mpd
    .replace(/initialization="([^"]+)"/g, (_m, p1: string) => {
      const clean = p1.replace(/^\/+/, '');
      if (clean.startsWith('session/')) return `initialization="${clean}"`;
      return `initialization="session/${safeId}/live/${clean}"`;
    })
    .replace(/media="([^"]+)"/g, (_m, p1: string) => {
      const clean = p1.replace(/^\/+/, '');
      if (clean.startsWith('session/')) return `media="${clean}"`;
      return `media="session/${safeId}/live/${clean}"`;
    })
    .replace(/suggestedPresentationDelay="PT(?:0|2)(?:\.0+)?S"/g, 'suggestedPresentationDelay="PT4S"');
  if (!out.includes('<UTCTiming') && out.includes('</MPD>')) {
    out = out.replace(
      '</MPD>',
      `\t<UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="${new Date().toISOString()}" />\n</MPD>`,
    );
  }
  return out;
}

function buildHeaderArgs(headers?: Record<string, string>): string[] {
  if (!headers) return [];
  const args: string[] = [];
  const headerLines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (!v) continue;
    if (k.toLowerCase() === 'user-agent') {
      args.push('-user_agent', v);
    } else {
      headerLines.push(`${k}: ${v}`);
    }
  }
  if (headerLines.length > 0) {
    args.push('-headers', `${headerLines.join('\r\n')}\r\n`);
  }
  return args;
}

export class LiveRemuxManager {
  private readonly baseDir: string;
  private readonly sessions = new Map<string, LiveRemuxSession>();
  private readonly inFlightStarts = new Map<string, Promise<string>>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(transcodeDir: string) {
    this.baseDir = path.join(transcodeDir, 'live');
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.cleanupTimer = setInterval(() => this.cleanupIdle(), 15_000);
    this.cleanupTimer.unref?.();
  }

  hasReusableSession(sessionId: string, signature: string, mode: LiveRemuxMode = 'dash'): boolean {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (s && !s.exited && s.mode === mode && s.signature === signature && fs.existsSync(s.manifestPath)) {
      s.lastAccess = Date.now();
      return true;
    }
    return false;
  }

  getRewrittenMpd(sessionId: string): string | null {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s || s.mode !== 'dash' || !fs.existsSync(s.manifestPath)) return null;
    s.lastAccess = Date.now();
    if (s.staticMpd) {
      return s.staticMpd;
    }
    try {
      const raw = fs.readFileSync(s.manifestPath, 'utf8');
      if (!raw.includes('<MPD')) return null;
      return buildStaticLiveDashMpdFromFfmpeg(raw, id);
    } catch {
      return null;
    }
  }

  getRewrittenHlsPlaylist(sessionId: string): string | null {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s || s.mode !== 'hls' || !fs.existsSync(s.manifestPath)) return null;
    s.lastAccess = Date.now();
    try {
      const raw = fs.readFileSync(s.manifestPath, 'utf8');
      if (!raw.includes('#EXTM3U')) return null;
      return rewriteLiveHlsPlaylist(raw, id);
    } catch {
      return null;
    }
  }

  async startOrReuseDash(
    rawSessionId: string,
    signature: string,
    candidates: LiveStreamCandidate[],
  ): Promise<string> {
    return this.startOrReuse(rawSessionId, 'dash', signature, candidates);
  }

  async startOrReuseHls(
    rawSessionId: string,
    signature: string,
    candidates: LiveStreamCandidate[],
  ): Promise<string> {
    return this.startOrReuse(rawSessionId, 'hls', signature, candidates);
  }

  private async startOrReuse(
    rawSessionId: string,
    mode: LiveRemuxMode,
    signature: string,
    candidates: LiveStreamCandidate[],
  ): Promise<string> {
    const sessionId = sanitizeSessionId(rawSessionId);
    if (this.hasReusableSession(sessionId, signature, mode)) {
      if (mode === 'hls') return buildLiveHlsMasterPlaylist(sessionId);
      const mpd = this.getRewrittenMpd(sessionId);
      if (mpd) return mpd;
    }

    const startKey = `${sessionId}:${mode}:${signature}`;
    const existing = this.inFlightStarts.get(startKey);
    if (existing) {
      return existing;
    }

    const task = (async () => {
      this.stopSession(sessionId);
      this.evictIfFull();

      if (candidates.length === 0) {
        throw new Error('No playable live stream candidates');
      }

      let lastErr: Error | null = null;
      for (const candidate of candidates) {
        try {
          return await this.launchCandidate(sessionId, mode, signature, candidate);
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          log.warn('Live remux candidate failed, trying next', {
            sessionId,
            mode,
            format: candidate.format,
            err: lastErr.message,
          });
        }
      }
      throw lastErr ?? new Error('All live stream candidates failed');
    })();

    this.inFlightStarts.set(startKey, task);
    try {
      return await task;
    } finally {
      if (this.inFlightStarts.get(startKey) === task) {
        this.inFlightStarts.delete(startKey);
      }
    }
  }

  private evictIfFull(): void {
    while (this.sessions.size >= MAX_CONCURRENT_LIVE) {
      let oldestId: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [id, s] of this.sessions) {
        if (s.lastAccess < oldestAt) {
          oldestAt = s.lastAccess;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      log.info('Evicting oldest live session', { sessionId: oldestId });
      this.stopSession(oldestId);
    }
  }

  private async launchCandidate(
    sessionId: string,
    mode: LiveRemuxMode,
    signature: string,
    candidate: LiveStreamCandidate,
  ): Promise<string> {
    const dir = path.join(this.baseDir, sessionId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, mode === 'hls' ? 'stream.m3u8' : 'stream.mpd');

    const headerArgs = buildHeaderArgs(candidate.headers);
    const outputArgs: string[] =
      mode === 'hls'
        ? [
            '-f',
            'hls',
            '-hls_time',
            '2',
            '-hls_list_size',
            '10',
            '-hls_delete_threshold',
            '4',
            '-hls_flags',
            'delete_segments+independent_segments+temp_file',
            '-hls_segment_filename',
            path.join(dir, 'chunk-%05d.ts'),
            manifestPath,
          ]
        : [
            '-avoid_negative_ts',
            'make_zero',
            '-f',
            'dash',
            '-seg_duration',
            '2',
            '-use_template',
            '1',
            '-use_timeline',
            '1',
            '-window_size',
            '30',
            '-extra_window_size',
            '10',
            '-remove_at_exit',
            '1',
            '-init_seg_name',
            'init-$RepresentationID$.m4s',
            '-media_seg_name',
            'chunk-$RepresentationID$-$Number$.m4s',
            manifestPath,
          ];

    const args: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      ...headerArgs,
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_delay_max',
      '3',
      '-rw_timeout',
      '15000000',
      '-i',
      candidate.url,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c:v',
      'copy',
      '-c:a',
      'copy',
      ...outputArgs,
    ];

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrTail = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-400);
    });

    const session: LiveRemuxSession = {
      sessionId,
      mode,
      signature,
      dir,
      manifestPath,
      proc,
      lastAccess: Date.now(),
      exited: false,
      loggedFirstAssets: new Set<string>(),
    };
    proc.once('exit', () => {
      session.exited = true;
    });
    this.sessions.set(sessionId, session);

    const startAt = Date.now();
    while (Date.now() - startAt < START_TIMEOUT_MS) {
      if (session.exited) {
        this.stopSession(sessionId);
        throw new Error(`ffmpeg exited early: ${stderrTail.trim() || 'no stderr'}`);
      }
      if (fs.existsSync(manifestPath)) {
        try {
          const raw = fs.readFileSync(manifestPath, 'utf8');
          if (mode === 'hls') {
            if (raw.includes('#EXTINF:')) {
              const segMatch = raw.match(/^(chunk-[0-9]+\.ts)$/m);
              if (segMatch) {
                const segPath = path.join(dir, segMatch[1]);
                if (fs.existsSync(segPath) && fs.statSync(segPath).size > 0) {
                  log.info('Live remux HLS started', { sessionId, format: candidate.format, quality: candidate.quality });
                  return buildLiveHlsMasterPlaylist(sessionId);
                }
              }
            }
          } else {
            const initPath = path.join(dir, 'init-0.m4s');
            const firstChunkPath = path.join(dir, 'chunk-0-1.m4s');
            if (
              isDashMpdReady(raw) &&
              fs.existsSync(initPath) &&
              fs.statSync(initPath).size > 0 &&
              fs.existsSync(firstChunkPath) &&
              fs.statSync(firstChunkPath).size > 0
            ) {
              const mpd = buildStaticLiveDashMpdFromFfmpeg(raw, sessionId);
              session.staticMpd = mpd;
              const videoBlock =
                raw.match(/<AdaptationSet[^>]*contentType="video"[^>]*>([\s\S]*?)<\/AdaptationSet>/)?.[1] ?? '';
              const audioBlock = raw.match(/<AdaptationSet[^>]*contentType="audio"[^>]*>([\s\S]*?)<\/AdaptationSet>/)?.[1];
              log.info('Live remux DASH started', {
                sessionId,
                format: candidate.format,
                quality: candidate.quality,
                videoCodecs: videoBlock.match(/codecs="([^"]+)"/)?.[1] ?? 'avc1.640028',
                audioCodecs: audioBlock ? audioBlock.match(/codecs="([^"]+)"/)?.[1] ?? 'mp4a.40.2' : 'none',
                videoSegMs: parseAdaptationSegMs(videoBlock, 16_000),
                audioSegMs: audioBlock ? parseAdaptationSegMs(audioBlock, 48_000) : 0,
              });
              return mpd;
            }
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    this.stopSession(sessionId);
    throw new Error(`Timed out waiting for live ${mode.toUpperCase()} manifest: ${stderrTail.trim() || candidate.format}`);
  }

  async serveAsset(req: IncomingMessage, res: ServerResponse, rawSessionId: string, filename: string): Promise<void> {
    const sessionId = sanitizeSessionId(rawSessionId);
    const s = this.sessions.get(sessionId);
    if (!s) {
      sendHttpError(res, 404, 'Live session not found');
      return;
    }
    if (!SAFE_ASSET_RE.test(filename)) {
      sendHttpError(res, 400, 'Invalid asset filename');
      return;
    }
    s.lastAccess = Date.now();
    if (filename === 'index.m3u8') {
      const playlist = this.getRewrittenHlsPlaylist(sessionId);
      if (!playlist) {
        sendHttpError(res, 404, 'Live playlist not ready');
        return;
      }
      const buf = Buffer.from(playlist, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(buf);
      return;
    }

    const filePath = path.join(s.dir, filename);
    let ready = false;
    try {
      ready = fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
    } catch {
      ready = false;
    }

    if (!ready && s.mode === 'dash' && filename.endsWith('.m4s') && !s.exited) {
      const chunkMatch = filename.match(/^chunk-(\d+)-(\d+)\.m4s$/);
      let tooOld = false;
      if (chunkMatch) {
        const rep = chunkMatch[1];
        const reqNum = Number.parseInt(chunkMatch[2], 10);
        try {
          const files = fs.readdirSync(s.dir);
          let minNum = Number.POSITIVE_INFINITY;
          const prefix = `chunk-${rep}-`;
          for (const f of files) {
            if (f.startsWith(prefix) && f.endsWith('.m4s')) {
              const numStr = f.slice(prefix.length, -4);
              if (/^\d+$/.test(numStr)) {
                minNum = Math.min(minNum, Number.parseInt(numStr, 10));
              }
            }
          }
          if (Number.isFinite(minNum) && reqNum < minNum) {
            tooOld = true;
          }
        } catch {
          // ignore
        }
      }

      if (!tooOld) {
        let aborted = req.destroyed || res.writableEnded;
        const onClose = () => {
          aborted = true;
        };
        req.once('close', onClose);
        try {
          const deadline = Date.now() + ASSET_WAIT_TIMEOUT_MS;
          while (!aborted && !s.exited && this.sessions.get(sessionId) === s && Date.now() < deadline) {
            try {
              if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
                ready = true;
                break;
              }
            } catch {
              // retry
            }
            s.lastAccess = Date.now();
            await new Promise((r) => setTimeout(r, 150));
          }
        } finally {
          req.removeListener('close', onClose);
        }
      }
    }

    if (!ready) {
      try {
        ready = fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
      } catch {
        ready = false;
      }
    }

    if (!ready) {
      if (!res.writableEnded && !req.destroyed) {
        log.warn('Live asset unavailable', { sessionId, filename, exited: s.exited });
        sendHttpError(res, 404, 'Live segment not ready');
      }
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (!res.writableEnded && !req.destroyed) {
        log.warn('Live asset unavailable', { sessionId, filename, exited: s.exited });
        sendHttpError(res, 404, 'Live segment not ready');
      }
      return;
    }

    s.lastAccess = Date.now();
    if (FIRST_LOGGED_ASSETS.has(filename) && s.loggedFirstAssets && !s.loggedFirstAssets.has(filename)) {
      s.loggedFirstAssets.add(filename);
      log.info('Live asset served', { sessionId, filename, size: stat.size });
    }

    const isAudioM4s = /^(?:init|chunk)-1(?:[.-]|$)/.test(filename);
    const contentType = filename.endsWith('.ts')
      ? 'video/mp2t'
      : isAudioM4s
        ? 'audio/mp4'
        : 'video/mp4';

    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'no-cache');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    stream.pipe(res);
  }

  touch(sessionId: string): void {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (s) s.lastAccess = Date.now();
  }

  stopSession(rawSessionId: string): void {
    const id = sanitizeSessionId(rawSessionId);
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    log.info('Live session stopped', { sessionId: id, mode: s.mode });
    if (!s.exited) {
      try {
        s.proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(s.dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private cleanupIdle(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (s.exited || now - s.lastAccess > IDLE_TIMEOUT_MS) {
        log.info('Stopping idle live session', { sessionId: id });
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
