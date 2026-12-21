import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createLogger } from '../logger.js';
import { sanitizeSessionId } from '../plex/playback/dashManager.js';
import { sendHttpError } from '../plex/serializer.js';

const log = createLogger('bili-dash');

export interface BiliDashSession {
  sessionId: string;
  signature: string;
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  durationMs: number;
  videoUrls: string[];
  audioUrls: string[];
  videoMime: string;
  audioMime: string;
  mpd: string;
  lastAccess: number;
}

const SESSION_IDLE_MS = 5 * 60 * 1000;

export class BilibiliDashManager {
  private readonly sessions = new Map<string, BiliDashSession>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.cleanupTimer = setInterval(() => this.cleanupIdle(), 30_000);
    this.cleanupTimer.unref?.();
  }

  getReusableMpd(sessionId: string, signature: string): string | null {
    const id = sanitizeSessionId(sessionId);
    const s = this.sessions.get(id);
    if (s && s.signature === signature) {
      s.lastAccess = Date.now();
      return s.mpd;
    }
    return null;
  }

  registerSession(session: Omit<BiliDashSession, 'lastAccess'>): void {
    const id = sanitizeSessionId(session.sessionId);
    this.sessions.set(id, {
      ...session,
      sessionId: id,
      lastAccess: Date.now(),
    });
  }

  touch(sessionId: string): void {
    const s = this.sessions.get(sanitizeSessionId(sessionId));
    if (s) s.lastAccess = Date.now();
  }

  stopSession(sessionId: string): void {
    this.sessions.delete(sanitizeSessionId(sessionId));
  }

  private cleanupIdle(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now - s.lastAccess > SESSION_IDLE_MS) {
        this.sessions.delete(id);
      }
    }
  }

  async proxyTrackAsset(
    req: IncomingMessage,
    res: ServerResponse,
    rawSessionId: string,
    track: 'video' | 'audio',
    baseHeaders: Record<string, string>,
  ): Promise<void> {
    const session = this.sessions.get(sanitizeSessionId(rawSessionId));
    if (!session) {
      sendHttpError(res, 404, 'Bilibili DASH session not found');
      return;
    }
    session.lastAccess = Date.now();

    const urls = track === 'video' ? session.videoUrls : session.audioUrls;
    if (urls.length === 0) {
      sendHttpError(res, 404, 'Bilibili track unavailable');
      return;
    }

    const reqHeaders: Record<string, string> = { ...baseHeaders };
    if (req.headers.range) {
      reqHeaders.Range = String(req.headers.range);
    }

    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    let lastStatus = 502;

    for (const url of urls) {
      const controller = new AbortController();
      const abortOnClose = () => controller.abort();
      res.once('close', abortOnClose);
      try {
        const upstream = await fetch(url, {
          method,
          headers: reqHeaders,
          signal: controller.signal,
        });
        if (!upstream.ok && upstream.status !== 206) {
          lastStatus = upstream.status;
          res.removeListener('close', abortOnClose);
          await upstream.body?.cancel().catch(() => {});
          continue;
        }

        res.statusCode = upstream.status;
        res.setHeader(
          'Content-Type',
          upstream.headers.get('content-type') ?? (track === 'video' ? session.videoMime : session.audioMime),
        );
        res.setHeader('Accept-Ranges', 'bytes');
        const contentRange = upstream.headers.get('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);
        res.setHeader('Cache-Control', 'no-cache');

        if (method === 'HEAD' || !upstream.body) {
          res.removeListener('close', abortOnClose);
          res.end();
          return;
        }

        const nodeStream = Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>);
        nodeStream.on('error', () => {
          if (!res.destroyed) res.destroy();
        });
        res.once('close', () => {
          nodeStream.destroy();
        });
        nodeStream.pipe(res);
        return;
      } catch (err) {
        res.removeListener('close', abortOnClose);
        if (res.destroyed) return;
        log.debug('Bilibili CDN track fetch failed, trying backup', {
          track,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!res.headersSent) {
      sendHttpError(res, lastStatus, 'Bilibili CDN fetch failed');
    }
  }

  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.sessions.clear();
  }
}
