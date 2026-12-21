import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBiliId, parseBiliId } from '../../bilibili/ids.js';
import { isLiveId, parseLiveId } from '../../live/ids.js';
import type { PlexRequestContext } from '../auth.js';
import { msToTicks, parseStreamId } from '../mapper.js';
import { sendEmptyOk, sendHttpError } from '../serializer.js';
import type { PlexDeps } from '../types.js';

export async function handleTimeline(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const ratingKey = ctx.url.searchParams.get('ratingKey') ?? '';
  const state = (ctx.url.searchParams.get('state') ?? 'playing').toLowerCase();
  const timeMs = Number.parseInt(ctx.url.searchParams.get('time') ?? '0', 10) || 0;
  const durationMs = Number.parseInt(ctx.url.searchParams.get('duration') ?? '0', 10) || 0;
  const sessionKey = ctx.sessionId || `${ctx.clientId}:${ratingKey}`;

  if (ratingKey) {
    const jfId = deps.store.getJellyfinId(ratingKey);
    if (jfId && isLiveId(jfId)) {
      const parsed = parseLiveId(jfId);
      if (state === 'stopped') {
        deps.activeSessions.delete(sessionKey);
      } else {
        const existing = deps.activeSessions.get(sessionKey);
        deps.activeSessions.set(sessionKey, {
          sessionId: sessionKey,
          ratingKey,
          jellyfinId: jfId,
          title: existing?.title ?? (parsed ? `${parsed.platform}:${parsed.roomId}` : `Live ${ratingKey}`),
          clientId: ctx.clientId,
          product: ctx.product || 'Plex',
          platform: ctx.platform || 'Unknown',
          state: state === 'paused' ? 'paused' : state === 'buffering' ? 'buffering' : 'playing',
          positionMs: timeMs,
          durationMs: durationMs || existing?.durationMs || 14_400_000,
          updatedAt: Date.now(),
          mode: existing?.mode ?? 'dash',
        });
      }
    } else if (jfId && isBiliId(jfId)) {
      const parsed = parseBiliId(jfId);
      if (state === 'stopped') {
        deps.activeSessions.delete(sessionKey);
      } else {
        const existing = deps.activeSessions.get(sessionKey);
        deps.activeSessions.set(sessionKey, {
          sessionId: sessionKey,
          ratingKey,
          jellyfinId: jfId,
          title: existing?.title ?? (parsed ? parsed.bvid : `Item ${ratingKey}`),
          clientId: ctx.clientId,
          product: ctx.product || 'Plex',
          platform: ctx.platform || 'Unknown',
          state: state === 'paused' ? 'paused' : state === 'buffering' ? 'buffering' : 'playing',
          positionMs: timeMs,
          durationMs: durationMs || existing?.durationMs || 0,
          updatedAt: Date.now(),
          mode: existing?.mode ?? 'dash',
        });
      }
      if (parsed && deps.bilibili.isLoggedIn()) {
        void deps.bilibili
          .getVideoDetail(parsed.bvid)
          .then((detail) => {
            const cid = parsed.kind === 'page' ? parsed.cid : detail.cid || detail.pages[0]?.cid || 0;
            return deps.bilibili.reportProgress(detail.aid, cid, Math.floor(timeMs / 1000), state === 'stopped');
          })
          .catch(() => {});
      }
    } else if (jfId) {
      const positionTicks = msToTicks(timeMs);
      if (state === 'stopped') {
        deps.activeSessions.delete(sessionKey);
        void deps.jellyfin.reportPlaybackStopped(jfId, jfId, positionTicks, sessionKey).catch(() => {});
      } else {
        const existing = deps.activeSessions.get(sessionKey);
        deps.activeSessions.set(sessionKey, {
          sessionId: sessionKey,
          ratingKey,
          jellyfinId: jfId,
          title: existing?.title ?? `Item ${ratingKey}`,
          clientId: ctx.clientId,
          product: ctx.product || 'Plex',
          platform: ctx.platform || 'Unknown',
          state: state === 'paused' ? 'paused' : state === 'buffering' ? 'buffering' : 'playing',
          positionMs: timeMs,
          durationMs: durationMs || existing?.durationMs || 0,
          updatedAt: Date.now(),
          mode: existing?.mode ?? 'directplay',
        });
        if (!existing) {
          void deps.jellyfin.reportPlaybackStart(jfId, jfId, sessionKey).catch(() => {});
        }
        void deps.jellyfin
          .reportPlaybackProgress(jfId, jfId, positionTicks, state === 'paused', sessionKey)
          .catch(() => {});
      }
    }
  }

  sendEmptyOk(req, res);
}

export async function handleScrobble(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  played: boolean,
): Promise<void> {
  const key = ctx.url.searchParams.get('key') ?? '';
  if (!key) {
    sendHttpError(res, 400, 'Missing key');
    return;
  }
  const jfId = deps.store.getJellyfinId(key);
  if (jfId) {
    await deps.jellyfin.markPlayed(jfId, played).catch(() => {});
  }
  sendEmptyOk(req, res);
}

export function handlePartSelect(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  partId: string,
): void {
  const rawAudio = ctx.url.searchParams.get('audioStreamID');
  const rawSub = ctx.url.searchParams.get('subtitleStreamID');
  const patch: { audioStreamIndex?: number; subtitleStreamIndex?: number } = {};

  if (rawAudio !== null) {
    const parsed = parseStreamId(rawAudio);
    if (parsed) patch.audioStreamIndex = parsed.streamIndex;
  }
  if (rawSub !== null) {
    if (rawSub === '0' || rawSub === '' || rawSub === '-1') {
      patch.subtitleStreamIndex = -1;
    } else {
      const parsed = parseStreamId(rawSub);
      if (parsed) patch.subtitleStreamIndex = parsed.streamIndex;
    }
  }

  deps.store.setTrackSelection(partId, patch);
  sendEmptyOk(req, res);
}
