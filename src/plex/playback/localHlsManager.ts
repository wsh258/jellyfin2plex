import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { createLogger } from '../../logger.js';
import { pipeToResponse } from '../../net/pipeToResponse.js';
import { readLines, sanitizeMediaOutput } from './mediaOutput.js';
import { sanitizeSessionId } from './dashManager.js';
import { INPUT_PROTOCOLS } from './strmProbe.js';
import { TranscodeSlots, type RunningTranscode, type TranscodeHolder } from './transcodeSlots.js';

const log = createLogger('local-hls');

const SESSION_IDLE_MS = 3 * 60 * 1000;
const START_TIMEOUT_MS = 25_000;
const SEGMENT_WAIT_TIMEOUT_MS = 25_000;
const POLL_INTERVAL_MS = 120;
const DEFAULT_SEGMENT_DURATION_SEC = 4;
const KEEP_BEHIND_SEGMENTS = 12;

export interface LocalHlsMasterOptions {
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  bandwidthBps: number;
  hasAudio: boolean;
}

export interface LocalHlsSessionOptions extends LocalHlsMasterOptions {
  sessionId: string;
  /** Whose share of the transcode slots it takes. */
  owner?: string;
  /** The session component of the URLs handed to the client. */
  urlId: string;
  signature: string;
  inputUrl: string;
  inputHeaders?: Record<string, string>;
  copyVideo: boolean;
  copyAudio: boolean;
  audioChannels: number;
  audioRelativeIndex?: number;
  startSec: number;
  durationMs: number;
  segmentDurationSec?: number;
  videoBitrateKbps?: number;
}

interface LocalHlsSession {
  id: string;
  dir: string;
  proc: ChildProcess | null;
  options: LocalHlsSessionOptions;
  segmentDurationSec: number;
  baseSegNum: number;
  generation: number;
  lastAccess: number;
  lastRestartAt: number;
  restarting: Promise<void> | null;
  stopping: boolean;
  exited: boolean;
  exitCode: number | null;
  lastStderr: string;
}

export function buildLocalHlsMasterPlaylist(sessionId: string, opts: LocalHlsMasterOptions): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  const vCodecStr = opts.videoCodec.toLowerCase() === 'hevc' ? 'hvc1.1.6.L120.90' : 'avc1.640028';
  const aCodec = opts.audioCodec.toLowerCase();
  const aCodecStr =
    aCodec === 'ac3'
      ? 'ac-3'
      : aCodec === 'eac3'
        ? 'ec-3'
        : aCodec === 'mp3'
          ? 'mp4a.40.34'
          : 'mp4a.40.2';
  const codecs = opts.hasAudio ? `${vCodecStr},${aCodecStr}` : vCodecStr;
  const width = opts.width > 0 ? opts.width : 1920;
  const height = opts.height > 0 ? opts.height : 1080;
  const bandwidth = Math.max(500_000, Math.round(opts.bandwidthBps || 4_000_000));

  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="${codecs}",RESOLUTION=${width}x${height}`,
    `/video/:/transcode/universal/session/${safeId}/localhls/index.m3u8`,
    '',
  ].join('\n');
}

export function buildLocalHlsVodPlaylist(
  sessionId: string,
  durationMs: number,
  segmentDurationSec = DEFAULT_SEGMENT_DURATION_SEC,
  startSec = 0,
): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  const segSec = Math.max(1, segmentDurationSec);
  const remainingSec = Math.max(segSec, durationMs / 1000 - Math.max(0, startSec));
  const totalSegments = Math.max(1, Math.ceil(remainingSec / segSec));
  const targetDuration = segSec + 6;
  const prefix = `/video/:/transcode/universal/session/${safeId}/localhls/`;

  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];

  for (let i = 0; i < totalSegments; i++) {
    const dur =
      i < totalSegments - 1
        ? segSec
        : Math.min(segSec, Math.max(0.5, remainingSec - (totalSegments - 1) * segSec));
    lines.push(`#EXTINF:${dur.toFixed(6)},`);
    lines.push(`${prefix}seg_${String(i).padStart(5, '0')}.ts`);
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

export function rewriteLocalHlsPlaylist(content: string, sessionId: string): string {
  const safeId = encodeURIComponent(sanitizeSessionId(sessionId));
  const prefix = `/video/:/transcode/universal/session/${safeId}/localhls/`;
  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          if (/^(?:https?:)?\//i.test(uri)) return `URI="${uri}"`;
          return `URI="${prefix}${uri.replace(/^\/+/, '')}"`;
        });
      }
      if (/^(?:https?:)?\//i.test(trimmed)) return trimmed;
      return `${prefix}${trimmed.replace(/^\/+/, '')}`;
    })
    .join('\n');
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileReady(filePath: string): boolean {
  try {
    return fs.statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

function segFilename(localNum: number): string {
  return `seg_${String(localNum).padStart(5, '0')}.ts`;
}

export class LocalHlsManager implements TranscodeHolder {
  private readonly rootDir: string;
  private readonly sessions = new Map<string, LocalHlsSession>();
  private readonly inFlightStarts = new Map<string, Promise<string>>();
  private dirSeq = 0;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    rootDir: string,
    private readonly slots = new TranscodeSlots(),
  ) {
    slots.add(this);
    this.rootDir = rootDir;
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.cleanupTimer = setInterval(() => this.cleanupIdle(), 30_000);
    this.cleanupTimer.unref?.();
  }

  private killProc(proc: ChildProcess | null): void {
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private removeDir(dir: string): void {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private spawnFfmpeg(session: LocalHlsSession, seekSec: number): void {
    const oldProc = session.proc;
    session.proc = null;
    session.generation++;
    const myGen = session.generation;
    session.exited = false;
    session.exitCode = null;
    session.lastStderr = '';
    session.lastRestartAt = Date.now();

    this.killProc(oldProc);
    this.removeDir(session.dir);
    fs.mkdirSync(session.dir, { recursive: true });

    const { options, segmentDurationSec } = session;
    const args: string[] = ['-hide_banner', '-loglevel', 'warning', '-y', '-fflags', '+genpts'];
    if (/^https?:\/\//i.test(options.inputUrl)) {
      args.push(...buildHeaderArgs(options.inputHeaders));
      args.push(
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '3',
        '-rw_timeout',
        '15000000',
        '-analyzeduration',
        '5000000',
        '-probesize',
        '10000000',
      );
    }
    if (seekSec > 0) {
      args.push('-ss', String(seekSec));
    }
    args.push('-protocol_whitelist', INPUT_PROTOCOLS, '-i', options.inputUrl);

    args.push('-map', '0:v:0');
    if (options.hasAudio) {
      const aIdx =
        options.audioRelativeIndex !== undefined && options.audioRelativeIndex >= 0 ? options.audioRelativeIndex : 0;
      args.push('-map', `0:a:${aIdx}?`);
    }
    args.push('-sn');

    if (options.copyVideo) {
      args.push('-c:v', 'copy');
    } else {
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
        '-g',
        String(segmentDurationSec * 24),
        '-keyint_min',
        String(segmentDurationSec * 24),
        '-sc_threshold',
        '0',
      );
      if (options.videoBitrateKbps && options.videoBitrateKbps > 0) {
        args.push(
          '-maxrate',
          `${Math.round(options.videoBitrateKbps * 1.2)}k`,
          '-bufsize',
          `${Math.round(options.videoBitrateKbps * 2)}k`,
        );
      }
    }

    if (options.hasAudio) {
      if (options.copyAudio) {
        args.push('-c:a', 'copy');
      } else {
        const ch = Math.min(options.audioChannels || 2, 6);
        args.push('-c:a', 'aac', '-ac', String(ch), '-ar', '48000', '-b:a', ch >= 6 ? '384k' : '192k');
      }
    }

    const playlistPath = path.join(session.dir, 'index.m3u8');
    args.push(
      '-f',
      'hls',
      '-hls_time',
      String(segmentDurationSec),
      '-hls_list_size',
      '0',
      '-hls_playlist_type',
      'event',
      '-hls_flags',
      'independent_segments+temp_file',
      '-hls_segment_filename',
      path.join(session.dir, 'seg_%05d.ts'),
      playlistPath,
    );

    log.info('Starting local ffmpeg VOD HLS session', {
      sessionId: session.id,
      copyVideo: options.copyVideo,
      copyAudio: options.copyAudio,
      videoCodec: options.videoCodec,
      audioCodec: options.audioCodec,
      seekSec,
      gen: myGen,
    });

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    session.proc = proc;

    readLines(proc.stderr, (lines) => {
      if (session.stopping || session.generation !== myGen) return;
      // Sanitised before truncating, so that a cut cannot hide a secret from the patterns.
      const msg = sanitizeMediaOutput(lines, [options.inputUrl], options.inputHeaders).trim();
      if (!msg) return;
      session.lastStderr = msg.slice(-400);
      log.warn('ffmpeg local HLS stderr', { sessionId: session.id, gen: myGen, msg: session.lastStderr });
    });
    proc.on('exit', (code) => {
      if (session.generation === myGen) {
        session.exited = true;
        session.exitCode = code;
      }
      log.debug('ffmpeg local HLS exited', { sessionId: session.id, gen: myGen, code });
    });
    proc.on('error', (err) => {
      if (session.generation === myGen) {
        session.exited = true;
        session.lastStderr = err.message;
      }
      if (!session.stopping) {
        log.warn('ffmpeg local HLS spawn error', { sessionId: session.id, gen: myGen, err: err.message });
      }
    });
  }

  private async restartAtSegment(session: LocalHlsSession, requestedSegNum: number): Promise<void> {
    if (session.restarting) {
      await session.restarting;
      const updatedLocal = requestedSegNum - session.baseSegNum;
      if (updatedLocal >= 0 && updatedLocal <= 15) {
        return;
      }
    }

    const doRestart = async () => {
      if (Date.now() - session.lastRestartAt < 800) {
        const local = requestedSegNum - session.baseSegNum;
        if (local >= 0 && local <= 10) return;
      }
      if (this.sessions.get(session.id) !== session || session.stopping) return;
      session.baseSegNum = Math.max(0, requestedSegNum);
      const seekSec = Math.max(0, session.options.startSec + session.baseSegNum * session.segmentDurationSec);
      this.spawnFfmpeg(session, seekSec);
    };

    session.restarting = doRestart().finally(() => {
      session.restarting = null;
    });
    await session.restarting;
  }

  private pruneOldSegments(dir: string, currentLocalNum: number): void {
    const minKeep = currentLocalNum - KEEP_BEHIND_SEGMENTS;
    if (minKeep <= 0) return;
    void fs.promises
      .readdir(dir)
      .then((files) => {
        for (const f of files) {
          const m = f.match(/^seg_(\d+)\.ts$/);
          if (!m) continue;
          const idx = Number.parseInt(m[1], 10);
          if (idx < minKeep) {
            void fs.promises.unlink(path.join(dir, f)).catch(() => {});
          }
        }
      })
      .catch(() => {});
  }

  async startOrReuse(options: LocalHlsSessionOptions): Promise<string> {
    const id = sanitizeSessionId(options.sessionId);
    const existing = this.sessions.get(id);
    if (existing && !existing.exited && !existing.stopping && existing.options.signature === options.signature) {
      existing.lastAccess = Date.now();
      return buildLocalHlsMasterPlaylist(existing.options.urlId, existing.options);
    }

    const inflightKey = `${id}:${options.signature}`;
    const inflight = this.inFlightStarts.get(inflightKey);
    if (inflight) return inflight;

    const task = this.startNewSession(id, { ...options, sessionId: id }).finally(() => {
      if (this.inFlightStarts.get(inflightKey) === task) {
        this.inFlightStarts.delete(inflightKey);
      }
    });
    this.inFlightStarts.set(inflightKey, task);
    return task;
  }

  private async startNewSession(id: string, options: LocalHlsSessionOptions): Promise<string> {
    // Replacing a session, after a seek say, takes no further slot.
    if (!this.sessions.has(id)) this.slots.claim(options.owner ?? '');
    this.stopSession(id);
    const dir = path.join(this.rootDir, `${id}-${++this.dirSeq}`);
    const segmentDurationSec = Math.max(1, options.segmentDurationSec ?? DEFAULT_SEGMENT_DURATION_SEC);
    const session: LocalHlsSession = {
      id,
      dir,
      proc: null,
      options,
      segmentDurationSec,
      baseSegNum: 0,
      generation: 0,
      lastAccess: Date.now(),
      lastRestartAt: 0,
      restarting: null,
      stopping: false,
      exited: false,
      exitCode: null,
      lastStderr: '',
    };
    this.sessions.set(id, session);
    this.spawnFfmpeg(session, Math.max(0, options.startSec));

    const firstSegPath = path.join(dir, segFilename(0));
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.sessions.get(id) !== session || session.stopping) {
        throw new Error('Local HLS session was stopped before startup completed');
      }
      if (fileReady(firstSegPath)) {
        session.lastAccess = Date.now();
        return buildLocalHlsMasterPlaylist(options.urlId, options);
      }
      if (session.exited) {
        const msg = session.lastStderr || 'no output';
        const code = session.exitCode ?? 'err';
        this.stopSession(id);
        throw new Error(`ffmpeg local HLS exited early (code=${code}): ${msg}`);
      }
      await sleep(POLL_INTERVAL_MS);
    }

    const msg = session.lastStderr || 'no output';
    this.stopSession(id);
    throw new Error(`Timed out waiting for local HLS segment: ${msg}`);
  }

  async serveAsset(req: IncomingMessage, res: ServerResponse, rawSessionId: string, filename: string): Promise<void> {
    if (!filename || filename.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
      res.statusCode = 400;
      res.end('Invalid filename');
      return;
    }

    const id = sanitizeSessionId(rawSessionId);
    const session = this.sessions.get(id);
    if (!session || session.stopping) {
      res.statusCode = 404;
      res.end('Local HLS session not found');
      return;
    }
    session.lastAccess = Date.now();

    if (filename === 'index.m3u8') {
      let body: string;
      if (session.options.durationMs > 0) {
        body = buildLocalHlsVodPlaylist(
          session.options.urlId,
          session.options.durationMs,
          session.segmentDurationSec,
          session.options.startSec,
        );
      } else {
        const playlistPath = path.join(session.dir, 'index.m3u8');
        if (!fs.existsSync(playlistPath)) {
          res.statusCode = 404;
          res.end('Playlist not ready');
          return;
        }
        body = rewriteLocalHlsPlaylist(fs.readFileSync(playlistPath, 'utf8'), session.options.urlId);
      }
      const buf = Buffer.from(body, 'utf8');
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

    const segMatch = filename.match(/^seg_(\d+)\.ts$/);
    if (segMatch) {
      const requestedSegNum = Number.parseInt(segMatch[1], 10);
      if (session.restarting) {
        await session.restarting;
      }

      let localNum = requestedSegNum - session.baseSegNum;
      if (localNum < 0) {
        await this.restartAtSegment(session, requestedSegNum);
        localNum = requestedSegNum - session.baseSegNum;
      } else if (localNum > 15 && !fileReady(path.join(session.dir, segFilename(localNum)))) {
        let highest = -1;
        try {
          const files = fs.readdirSync(session.dir);
          for (const f of files) {
            const m = f.match(/^seg_(\d+)\.ts$/);
            if (m) highest = Math.max(highest, Number.parseInt(m[1], 10));
          }
        } catch {
          // ignore
        }
        if (localNum > highest + 8) {
          await this.restartAtSegment(session, requestedSegNum);
          localNum = requestedSegNum - session.baseSegNum;
        }
      }

      if (localNum < 0) localNum = 0;
      const startGen = session.generation;
      const targetPath = path.join(session.dir, segFilename(localNum));
      const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;

      while (!fileReady(targetPath)) {
        if (
          this.sessions.get(id) !== session ||
          session.stopping ||
          (!session.restarting && session.generation !== startGen) ||
          session.exited ||
          Date.now() >= deadline
        ) {
          res.statusCode = 404;
          res.end('HLS segment not ready');
          return;
        }
        await sleep(POLL_INTERVAL_MS);
      }

      session.lastAccess = Date.now();
      let stat: fs.Stats;
      try {
        stat = fs.statSync(targetPath);
      } catch {
        res.statusCode = 404;
        res.end('HLS segment not ready');
        return;
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Cache-Control', 'public, max-age=60');
      if (req.method === 'HEAD') {
        res.end();
        this.pruneOldSegments(session.dir, localNum);
        return;
      }
      pipeToResponse(fs.createReadStream(targetPath), res);
      this.pruneOldSegments(session.dir, localNum);
      return;
    }

    res.statusCode = 404;
    res.end('Unsupported local HLS asset');
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sanitizeSessionId(sessionId));
  }

  touch(sessionId: string): void {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (s) s.lastAccess = Date.now();
  }

  stopSession(sessionId: string): void {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s) return;
    s.stopping = true;
    s.generation++;
    this.sessions.delete(id);

    const proc = s.proc;
    s.proc = null;
    if (proc && proc.exitCode === null && !proc.killed) {
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(killTimer);
        this.removeDir(s.dir);
      };
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        cleanup();
      }, 1500);
      killTimer.unref?.();
      proc.once('exit', cleanup);
      try {
        proc.kill('SIGTERM');
      } catch {
        cleanup();
      }
    } else {
      this.removeDir(s.dir);
    }
  }

  runningTranscodes(): RunningTranscode[] {
    return Array.from(this.sessions.values()).map((s) => ({
      owner: s.options.owner ?? '',
      lastAccess: s.lastAccess,
      stop: () => this.stopSession(s.id),
    }));
  }

  private cleanupIdle(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now - s.lastAccess > SESSION_IDLE_MS) {
        log.debug('Cleaning up idle local HLS session', { sessionId: id });
        this.stopSession(id);
      }
    }
  }

  dispose(): void {
    this.slots.remove(this);
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const id of Array.from(this.sessions.keys())) {
      this.stopSession(id);
    }
  }
}
