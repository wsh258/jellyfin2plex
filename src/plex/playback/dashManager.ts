import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../logger.js';
import { readLines, sanitizeMediaOutput } from './mediaOutput.js';
import { INPUT_PROTOCOLS } from './strmProbe.js';
import { TranscodeSlots, type RunningTranscode, type TranscodeHolder } from './transcodeSlots.js';

const log = createLogger('dash-manager');

let ffmpegAvailableCache: boolean | null = null;

export function isFfmpegAvailable(): boolean {
  if (ffmpegAvailableCache !== null) return ffmpegAvailableCache;
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 });
    ffmpegAvailableCache = true;
  } catch {
    ffmpegAvailableCache = false;
  }
  return ffmpegAvailableCache;
}

/** Forgets the cached ffmpeg probe, for tests that change PATH. */
export function resetFfmpegAvailability(): void {
  ffmpegAvailableCache = null;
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

export function buildSplitDashMpd(params: {
  sessionId: string;
  durationMs: number;
  segmentDurationSec: number;
  width: number;
  height: number;
  videoCodec: string;
  videoBitDepth?: number;
  audioCodec: string;
  audioChannels: number;
  audioSampleRate: number;
  videoBitrateBps: number;
  audioBitrateBps: number;
  hasAudio?: boolean;
}): string {
  const dur = formatIsoDuration(params.durationMs);
  let vCodecStr = 'avc1.640028';
  if (params.videoCodec === 'hevc') {
    const is10Bit = (params.videoBitDepth ?? 8) >= 10;
    const is4k = params.width > 1920 || params.height > 1080;
    vCodecStr = is10Bit
      ? is4k
        ? 'hvc1.2.4.L153.B0'
        : 'hvc1.2.4.L120.B0'
      : is4k
        ? 'hvc1.1.6.L153.90'
        : 'hvc1.1.6.L120.90';
  }
  const aCodecStr =
    params.audioCodec === 'ac3'
      ? 'ac-3'
      : params.audioCodec === 'eac3'
        ? 'ec-3'
        : params.audioCodec === 'opus'
          ? 'opus'
          : 'mp4a.40.2';

  const audioSet =
    params.hasAudio === false
      ? ''
      : `\n\t\t<AdaptationSet segmentAlignment="true" contentType="audio">
\t\t\t<SegmentTemplate timescale="1" duration="${params.segmentDurationSec}" initialization="session/${params.sessionId}/$RepresentationID$/header" media="session/${params.sessionId}/$RepresentationID$/$Number$.m4s" startNumber="1" />
\t\t\t<Representation id="1" mimeType="audio/mp4" codecs="${aCodecStr}" bandwidth="${params.audioBitrateBps}" audioSamplingRate="${params.audioSampleRate}">
\t\t\t\t<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${params.audioChannels}" />
\t\t\t</Representation>
\t\t</AdaptationSet>`;

  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xsi:schemaLocation="urn:mpeg:dash:schema:mpd:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="${dur}"
	maxSegmentDuration="PT${params.segmentDurationSec + 2}S"
	minBufferTime="PT${params.segmentDurationSec}S">
	<Period start="PT0S" id="0" duration="${dur}">
		<AdaptationSet segmentAlignment="true" contentType="video">
			<SegmentTemplate timescale="1" duration="${params.segmentDurationSec}" initialization="session/${params.sessionId}/$RepresentationID$/header" media="session/${params.sessionId}/$RepresentationID$/$Number$.m4s" startNumber="1" />
			<Representation id="0" mimeType="video/mp4" codecs="${vCodecStr}" bandwidth="${params.videoBitrateBps}" width="${params.width}" height="${params.height}" />
		</AdaptationSet>${audioSet}
	</Period>
</MPD>
`;
}

export function buildMuxedFallbackMpd(params: {
  sessionId: string;
  durationMs: number;
  segmentDurationSec: number;
  width: number;
  height: number;
  videoCodec: string;
  videoBitrateBps: number;
}): string {
  const dur = formatIsoDuration(params.durationMs);
  const vCodecStr = params.videoCodec === 'hevc' ? 'hvc1.1.6.L120.90' : 'avc1.640028';
  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="${dur}"
	maxSegmentDuration="PT${params.segmentDurationSec + 2}S"
	minBufferTime="PT${params.segmentDurationSec}S">
	<Period start="PT0S" id="0" duration="${dur}">
		<AdaptationSet segmentAlignment="true">
			<SegmentTemplate timescale="1" duration="${params.segmentDurationSec}" initialization="session/${params.sessionId}/$RepresentationID$/header" media="session/${params.sessionId}/$RepresentationID$/$Number$.m4s" startNumber="0" />
			<Representation id="0" mimeType="video/mp4" codecs="${vCodecStr},mp4a.40.2" bandwidth="${params.videoBitrateBps}" width="${params.width}" height="${params.height}" />
		</AdaptationSet>
	</Period>
</MPD>
`;
}

export interface DashSessionOptions {
  sessionId: string;
  /** Whose share of the transcode slots it takes. */
  owner?: string;
  signature: string;
  buildInputUrl: (startSec: number) => string;
  inputHeaders?: Record<string, string>;
  hasAudio?: boolean;
  serverSideSeek: boolean;
  copyVideo: boolean;
  copyAudio: boolean;
  videoCodec?: string;
  useAacBsf?: boolean;
  targetAudioCodec: string;
  audioChannels: number;
  audioRelativeIndex?: number;
  segmentDurationSec: number;
  startSec: number;
  videoBitrateKbps?: number;
  onBeforeRestart?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
}

interface DashSession {
  id: string;
  dir: string;
  proc: ChildProcess | null;
  options: DashSessionOptions;
  baseSegNum: number; // segment number corresponding to ffmpeg's output segment #1
  generation: number;
  lastAccess: number;
  lastRestartAt: number;
  stopping: boolean;
  exited: boolean;
  restarting: Promise<void> | null;
  fallbackMainUrl?: string; // used when ffmpeg is absent
  fallbackJellyfinApiKey?: string;
}

const SESSION_IDLE_MS = 3 * 60 * 1000;

export class DashManager implements TranscodeHolder {
  private readonly rootDir: string;
  private readonly sessions = new Map<string, DashSession>();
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
    if (!proc || proc.killed) return;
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

  private spawnFfmpeg(session: DashSession, startSec: number): void {
    const oldProc = session.proc;
    session.proc = null;
    session.generation++;
    const myGen = session.generation;
    session.exited = false;
    session.lastRestartAt = Date.now();

    this.killProc(oldProc);
    this.removeDir(session.dir);
    fs.mkdirSync(path.join(session.dir, '0'), { recursive: true });
    fs.mkdirSync(path.join(session.dir, '1'), { recursive: true });

    const { options } = session;
    const inputUrl = options.buildInputUrl(startSec);
    const args: string[] = ['-hide_banner', '-loglevel', 'warning', '-y', '-fflags', '+genpts'];

    if (inputUrl.startsWith('http://') || inputUrl.startsWith('https://')) {
      if (options.inputHeaders) {
        const headerLines: string[] = [];
        for (const [k, v] of Object.entries(options.inputHeaders)) {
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
      }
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

    if (!options.serverSideSeek && startSec > 0) {
      args.push('-ss', String(startSec));
    }
    args.push('-protocol_whitelist', INPUT_PROTOCOLS, '-i', inputUrl);

    const hasAudio = options.hasAudio !== false;
    const audioMap =
      !options.serverSideSeek && options.audioRelativeIndex !== undefined && options.audioRelativeIndex >= 0
        ? `0:a:${options.audioRelativeIndex}?`
        : '0:a:0?';
    if (hasAudio) {
      args.push('-map', '0:v:0', '-map', audioMap);
    } else {
      args.push('-map', '0:v:0');
    }

    if (options.copyVideo) {
      args.push('-c:v', 'copy');
      if ((options.videoCodec ?? '').toLowerCase() === 'hevc') {
        args.push('-tag:v', 'hvc1');
      } else if (options.useAacBsf) {
        args.push('-tag:v', 'avc1');
      }
    } else {
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-g',
        String(options.segmentDurationSec * 24),
        '-keyint_min',
        String(options.segmentDurationSec * 24),
        '-sc_threshold',
        '0',
      );
      if (options.videoBitrateKbps) {
        args.push(
          '-b:v',
          `${options.videoBitrateKbps}k`,
          '-maxrate',
          `${Math.round(options.videoBitrateKbps * 1.2)}k`,
          '-bufsize',
          `${Math.round(options.videoBitrateKbps * 2)}k`,
        );
      }
    }

    if (hasAudio) {
      if (options.copyAudio) {
        args.push('-c:a', 'copy');
        if (options.useAacBsf) {
          args.push('-tag:a', 'mp4a', '-bsf:a', 'aac_adtstoasc');
        }
      } else {
        args.push(
          '-c:a',
          'aac',
          '-ac',
          String(Math.min(options.audioChannels || 2, 6)),
          '-ar',
          '48000',
          '-b:a',
          options.audioChannels >= 6 ? '384k' : '192k',
        );
      }
    }

    if (!options.serverSideSeek && startSec > 0) {
      args.push('-output_ts_offset', String(startSec));
    }

    args.push(
      '-f',
      'dash',
      '-seg_duration',
      String(options.segmentDurationSec),
      '-use_timeline',
      '0',
      '-use_template',
      '1',
      '-init_seg_name',
      '$RepresentationID$/header',
      '-media_seg_name',
      '$RepresentationID$/$Number$.m4s',
      '-adaptation_sets',
      hasAudio ? 'id=0,streams=v id=1,streams=a' : 'id=0,streams=v',
      path.join(session.dir, 'manifest.mpd'),
    );

    log.info('Starting ffmpeg DASH session', {
      sessionId: session.id,
      serverSideSeek: options.serverSideSeek,
      copyVideo: options.copyVideo,
      copyAudio: options.copyAudio,
      useAacBsf: Boolean(options.useAacBsf),
      startSec,
      gen: myGen,
    });

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    session.proc = proc;

    readLines(proc.stderr, (lines) => {
      if (session.stopping || session.generation !== myGen) return;
      // Sanitised before truncating, so that a cut cannot hide a secret from the patterns.
      const msg = sanitizeMediaOutput(lines, [inputUrl], options.inputHeaders).trim();
      if (!msg) return;
      log.warn('ffmpeg stderr', { sessionId: session.id, gen: myGen, msg: msg.slice(0, 400) });
    });
    proc.on('exit', (code) => {
      if (session.generation === myGen) {
        session.exited = true;
      }
      log.debug('ffmpeg exited', { sessionId: session.id, gen: myGen, code });
    });
    proc.on('error', (err) => {
      if (session.generation === myGen) {
        session.exited = true;
      }
      if (!session.stopping) {
        log.warn('ffmpeg spawn error', { sessionId: session.id, gen: myGen, err: err.message });
      }
    });
  }

  private async restartAtSegment(session: DashSession, requestedSegNum: number): Promise<void> {
    if (session.restarting) {
      await session.restarting;
      // After waiting for an in-flight restart, check if it now covers requestedSegNum
      const updatedLocal = requestedSegNum - session.baseSegNum + 1;
      if (updatedLocal >= 1 && updatedLocal <= 15) {
        return;
      }
    }

    const doRestart = async () => {
      // Avoid thrashing if another track already restarted near this segment just moments ago
      if (Date.now() - session.lastRestartAt < 800) {
        const local = requestedSegNum - session.baseSegNum + 1;
        if (local >= 1 && local <= 10) return;
      }
      session.baseSegNum = requestedSegNum;
      const startSec = Math.max(0, (requestedSegNum - 1) * session.options.segmentDurationSec);
      this.killProc(session.proc);
      if (session.options.onBeforeRestart) {
        try {
          await session.options.onBeforeRestart();
        } catch {
          // ignore cleanup failure
        }
      }
      // Make sure session wasn't stopped while awaiting cleanup
      if (this.sessions.get(session.id) !== session || session.stopping) return;
      this.spawnFfmpeg(session, startSec);
    };

    session.restarting = doRestart().finally(() => {
      session.restarting = null;
    });
    await session.restarting;
  }

  startSession(options: DashSessionOptions): void {
    const id = sanitizeSessionId(options.sessionId);
    const existing = this.sessions.get(id);
    // Reuse running session when client refetches start.mpd with the same signature (PS5 fetches MPD twice!)
    if (existing && !existing.fallbackMainUrl && !existing.exited && existing.options.signature === options.signature) {
      existing.lastAccess = Date.now();
      log.debug('Reusing active DASH session on MPD refetch', { sessionId: id });
      return;
    }

    // Replacing a session, after a seek say, takes no further slot.
    if (!existing || existing.fallbackMainUrl) this.slots.claim(options.owner ?? '');
    this.stopSession(id);
    const dir = path.join(this.rootDir, `${id}-${++this.dirSeq}`);
    const baseSegNum = Math.floor(options.startSec / options.segmentDurationSec) + 1;
    const session: DashSession = {
      id,
      dir,
      proc: null,
      options: { ...options, sessionId: id },
      baseSegNum,
      generation: 0,
      lastAccess: Date.now(),
      lastRestartAt: 0,
      stopping: false,
      exited: false,
      restarting: null,
    };
    this.sessions.set(id, session);
    this.spawnFfmpeg(session, options.startSec);
  }

  registerFallbackSession(sessionId: string, fallbackMainUrl: string, apiKey: string): void {
    const id = sanitizeSessionId(sessionId);
    this.stopSession(id);
    this.sessions.set(id, {
      id,
      dir: '',
      proc: null,
      options: {
        sessionId: id,
        signature: `fallback:${fallbackMainUrl}`,
        buildInputUrl: () => fallbackMainUrl,
        serverSideSeek: false,
        copyVideo: true,
        copyAudio: true,
        targetAudioCodec: 'aac',
        audioChannels: 2,
        segmentDurationSec: 6,
        startSec: 0,
      },
      baseSegNum: 0,
      generation: 0,
      lastAccess: Date.now(),
      lastRestartAt: 0,
      stopping: false,
      exited: true,
      restarting: null,
      fallbackMainUrl,
      fallbackJellyfinApiKey: apiKey,
    });
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sanitizeSessionId(sessionId));
  }

  touch(sessionId: string): void {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (s) s.lastAccess = Date.now();
  }

  isFallback(sessionId: string): { mainUrl: string; apiKey: string } | null {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (s?.fallbackMainUrl) {
      s.lastAccess = Date.now();
      return { mainUrl: s.fallbackMainUrl, apiKey: s.fallbackJellyfinApiKey ?? '' };
    }
    return null;
  }

  async waitForInit(sessionId: string, repId: string, timeoutMs = 25_000): Promise<string | null> {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s || s.fallbackMainUrl || s.stopping) return null;
    s.lastAccess = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (s.restarting) {
        await s.restarting;
      }
      if (this.sessions.get(id) !== s || s.stopping) return null;
      const startGen = s.generation;
      const target = path.join(s.dir, repId, 'header');
      const found = await this.waitForStableFile(s, target, timeoutMs);
      if (found) return found;
      if (this.sessions.get(id) !== s || s.stopping) return null;
      if (s.generation === startGen && !s.restarting) return null;
    }
    return null;
  }

  async waitForSegment(
    sessionId: string,
    repId: string,
    requestedSegNum: number,
    timeoutMs = 30_000,
  ): Promise<string | null> {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s || s.fallbackMainUrl) return null;
    s.lastAccess = Date.now();

    if (s.restarting) {
      await s.restarting;
    }

    let localNum = requestedSegNum - s.baseSegNum + 1;
    if (localNum < 1) {
      await this.restartAtSegment(s, requestedSegNum);
      localNum = requestedSegNum - s.baseSegNum + 1;
    } else if (localNum > 15 && !fs.existsSync(path.join(s.dir, repId, `${localNum}.m4s`))) {
      let highest = 0;
      try {
        const files = fs.readdirSync(path.join(s.dir, repId));
        for (const f of files) {
          const m = f.match(/^(\d+)\.m4s$/);
          if (m) highest = Math.max(highest, Number(m[1]));
        }
      } catch {
        // ignore
      }
      if (localNum > highest + 8) {
        await this.restartAtSegment(s, requestedSegNum);
        localNum = requestedSegNum - s.baseSegNum + 1;
      }
    }

    if (localNum < 1) localNum = 1;
    const target = path.join(s.dir, repId, `${localNum}.m4s`);
    const found = await this.waitForStableFile(s, target, timeoutMs);
    if (found && !s.stopping) {
      this.pruneOldSegments(path.join(s.dir, repId), localNum);
    }
    return found;
  }

  private pruneOldSegments(repDir: string, currentLocalNum: number): void {
    const minKeep = currentLocalNum - 8;
    if (minKeep <= 1) return;
    void fs.promises
      .readdir(repDir)
      .then((files) => {
        for (const f of files) {
          const m = f.match(/^(\d+)\.m4s$/);
          if (!m) continue;
          const idx = Number.parseInt(m[1], 10);
          if (idx < minKeep) {
            void fs.promises.unlink(path.join(repDir, f)).catch(() => {});
          }
        }
      })
      .catch(() => {});
  }

  private async waitForStableFile(session: DashSession, filePath: string, timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    const startGen = session.generation;
    while (Date.now() < deadline) {
      if (this.sessions.get(session.id) !== session || session.stopping) return null;
      // If a concurrent restart bumped generation, stop waiting on the stale path
      if (session.generation !== startGen) {
        return null;
      }
      if (fs.existsSync(filePath)) {
        try {
          const stat = fs.statSync(filePath);
          if (stat.size > 0) return filePath;
        } catch {
          // continue waiting
        }
      }
      if (session.exited) {
        try {
          return fs.statSync(filePath).size > 0 ? filePath : null;
        } catch {
          return null;
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  }

  stopSession(sessionId: string): void {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (!s) return;
    s.stopping = true;
    s.generation++;
    this.sessions.delete(id);
    if (s.options.onStop) {
      void Promise.resolve(s.options.onStop()).catch(() => {});
    }
    const proc = s.proc;
    s.proc = null;
    if (proc && proc.exitCode === null && !proc.killed) {
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(killTimer);
        if (s.dir) this.removeDir(s.dir);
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
      if (s.dir) this.removeDir(s.dir);
    }
  }

  runningTranscodes(): RunningTranscode[] {
    return Array.from(this.sessions.values())
      .filter((s) => !s.fallbackMainUrl) // Those run no ffmpeg.
      .map((s) => ({ owner: s.options.owner ?? '', lastAccess: s.lastAccess, stop: () => this.stopSession(s.id) }));
  }

  private cleanupIdle(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now - s.lastAccess > SESSION_IDLE_MS) {
        log.info('Stopping idle DASH session', { sessionId: id });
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
