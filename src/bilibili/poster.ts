import { spawn } from 'node:child_process';
import { isFfmpegAvailable } from '../plex/playback/dashManager.js';

interface CachedPoster {
  buffer: Buffer;
  contentType: string;
  fetchedAt: number;
}

const POSTER_CACHE_MAX = 300;
const POSTER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CONCURRENT_FFMPEG = 4;

const posterCache = new Map<string, CachedPoster>();
const inFlightPosters = new Map<string, Promise<{ buffer: Buffer; contentType: string }>>();

let activeFfmpeg = 0;
const ffmpegWaiters: Array<() => void> = [];

function acquireFfmpegSlot(): Promise<void> {
  if (activeFfmpeg < MAX_CONCURRENT_FFMPEG) {
    activeFfmpeg++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    ffmpegWaiters.push(() => {
      activeFfmpeg++;
      resolve();
    });
  });
}

function releaseFfmpegSlot(): void {
  activeFfmpeg = Math.max(0, activeFfmpeg - 1);
  const next = ffmpegWaiters.shift();
  if (next) next();
}

function toEven(n: number): number {
  return Math.max(2, Math.round(n / 2) * 2);
}

export function resolvePosterDimensions(maxWidth?: number, maxHeight?: number): { width: number; height: number } {
  if (maxWidth && maxHeight && maxHeight > maxWidth) {
    const w = Math.min(480, Math.max(200, toEven(maxWidth)));
    const h = Math.min(720, Math.max(300, toEven(maxHeight)));
    return { width: w, height: h };
  }
  return { width: 400, height: 600 };
}

export function optimizeBiliThumbUrl(pic: string, targetW: number): string {
  if (!pic) return pic;
  if (pic.includes('hdslb.com') && !pic.includes('@') && /\.(jpg|jpeg|png|webp)$/i.test(pic)) {
    return `${pic}@${Math.max(targetW, 480)}w.jpg`;
  }
  return pic;
}

async function fetchSourceImage(
  picUrl: string,
  headers: Record<string, string>,
  targetW: number,
): Promise<{ buffer: Buffer; contentType: string }> {
  const optimized = optimizeBiliThumbUrl(picUrl, targetW);
  const candidates = optimized !== picUrl ? [optimized, picUrl] : [picUrl];
  let lastErr: unknown;

  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length === 0) {
        lastErr = new Error('Empty image body');
        continue;
      }
      return {
        buffer,
        contentType: res.headers.get('content-type') ?? 'image/jpeg',
      };
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Image fetch failed');
}

async function renderWithFfmpeg(src: Buffer, width: number, height: number): Promise<Buffer | null> {
  if (!isFfmpegAvailable()) return null;
  await acquireFfmpegSlot();
  try {
    return await new Promise<Buffer | null>((resolve) => {
      const filter =
        `split[bg][fg];` +
        `[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=16:2,eq=brightness=-0.30:saturation=0.7[bg2];` +
        `[fg]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg2];` +
        `[bg2][fg2]overlay=(W-w)/2:(H-h)/2`;

      const child = spawn(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-filter_complex',
          filter,
          '-frames:v',
          '1',
          '-q:v',
          '4',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );

      const chunks: Buffer[] = [];
      let settled = false;
      const done = (out: Buffer | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve(out);
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done(null);
      }, 10_000);

      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', () => done(null));
      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          const out = Buffer.concat(chunks);
          done(out.length > 0 ? out : null);
        } else {
          done(null);
        }
      });

      child.stdin.on('error', () => {
        // ignore EPIPE when ffmpeg exits early
      });
      child.stdin.end(src);
    });
  } finally {
    releaseFfmpegSlot();
  }
}

export async function renderWidthFitPoster(
  picUrl: string,
  headers: Record<string, string>,
  opts?: { width?: number; height?: number },
): Promise<{ buffer: Buffer; contentType: string }> {
  const { width, height } = resolvePosterDimensions(opts?.width, opts?.height);
  const key = `${picUrl}|${width}x${height}`;

  const cached = posterCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < POSTER_CACHE_TTL_MS) {
    posterCache.delete(key);
    posterCache.set(key, cached);
    return { buffer: cached.buffer, contentType: cached.contentType };
  }

  const pending = inFlightPosters.get(key);
  if (pending) return pending;

  const task = (async () => {
    const src = await fetchSourceImage(picUrl, headers, width);
    const rendered = await renderWithFfmpeg(src.buffer, width, height);
    const result = rendered
      ? { buffer: rendered, contentType: 'image/jpeg' }
      : src;

    posterCache.set(key, { ...result, fetchedAt: Date.now() });
    while (posterCache.size > POSTER_CACHE_MAX) {
      const oldest = posterCache.keys().next().value;
      if (oldest === undefined) break;
      posterCache.delete(oldest);
    }
    return result;
  })().finally(() => {
    inFlightPosters.delete(key);
  });

  inFlightPosters.set(key, task);
  return task;
}
