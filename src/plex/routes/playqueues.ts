import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBiliId, isBiliSection, makeBiliPageId, parseBiliId } from '../../bilibili/ids.js';
import { mapBiliPageToPlex, mapBiliSummaryToPlex } from '../../bilibili/mapper.js';
import { isLiveId, isLiveSection, parseLiveId } from '../../live/ids.js';
import { mapLiveRoomToPlex } from '../../live/mapper.js';
import type { PlexRequestContext } from '../auth.js';
import { mapJellyfinItemToPlex } from '../mapper.js';
import { classifyClient } from '../playback/decision.js';
import { sendHttpError, sendPlex, type PlexNode } from '../serializer.js';
import { PLEX_LIBRARY_IDENTIFIER, type PlexDeps } from '../types.js';

interface PlayQueueEntry {
  playQueueItemID: number;
  ratingKey: string;
}

interface PlayQueue {
  id: number;
  sourceURI: string;
  items: PlayQueueEntry[];
  selectedItemID: number;
  selectedOffset: number;
  shuffled: boolean;
  version: number;
  updatedAt: number;
}

let nextQueueId = 1;
let nextQueueItemId = 1;
const queues = new Map<number, PlayQueue>();

function extractRatingKeyFromUri(uri: string): string | null {
  if (!uri) return null;
  const decoded = decodeURIComponent(uri);
  const m = decoded.match(/\/library\/metadata\/(\d+|[0-9a-f]{32})/i);
  if (m) return m[1];
  const m2 = decoded.match(/metadata\/(\d+|[0-9a-f]{32})/i);
  if (m2) return m2[1];
  return null;
}

async function renderPlayQueue(queue: PlayQueue, ctx: PlexRequestContext, deps: PlexDeps): Promise<PlexNode[]> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const out: PlexNode[] = [];
  for (const entry of queue.items) {
    const jfId = deps.store.getJellyfinId(entry.ratingKey);
    if (!jfId) continue;
    try {
      if (isLiveId(jfId)) {
        const parsed = parseLiveId(jfId);
        if (!parsed) continue;
        const sec = deps.store.getSections().find((s) => isLiveSection(s));
        const detail = await deps.live.getRoomDetail(parsed.platform, parsed.roomId);
        const node = mapLiveRoomToPlex(detail, deps.store, sec, {
          includeMedia: true,
          introduction: detail.introduction,
        });
        node.playQueueItemID = entry.playQueueItemID;
        out.push(node);
        continue;
      }
      if (isBiliId(jfId)) {
        const parsed = parseBiliId(jfId);
        if (!parsed) continue;
        const sec = deps.store.getSections().find((s) => isBiliSection(s));
        const detail = await deps.bilibili.getVideoDetail(parsed.bvid);
        const cid = parsed.kind === 'page' ? parsed.cid : detail.cid || detail.pages[0]?.cid || 0;
        const subtitles = cid > 0 ? await deps.bilibili.getSubtitles(detail.bvid, cid).catch(() => []) : [];
        const selectedSubtitleIndex = deps.store.getTrackSelection(entry.ratingKey).subtitleStreamIndex;
        const node =
          parsed.kind === 'page'
            ? mapBiliPageToPlex(
                detail,
                detail.pages.find((p) => p.cid === parsed.cid || p.page === parsed.page) ??
                  detail.pages[0] ?? {
                    cid: parsed.cid,
                    page: parsed.page,
                    part: `P${parsed.page}`,
                    durationSec: detail.durationSec,
                  },
                deps.store,
                sec,
                { includeMedia: true, subtitles, selectedSubtitleIndex },
              )
            : mapBiliSummaryToPlex(detail, deps.store, sec, {
                includeMedia: true,
                width: detail.dimension?.width,
                height: detail.dimension?.height,
                subtitles,
                selectedSubtitleIndex,
              });
        node.playQueueItemID = entry.playQueueItemID;
        out.push(node);
        continue;
      }
      const item = await deps.jellyfin.getItem(jfId);
      const sec = await deps.jellyfin.findSectionForItem(item);
      const node = mapJellyfinItemToPlex(item, deps.store, sec, {
        includeMedia: true,
        includeFullStreams: true,
        exposeEmbeddedSubtitleKeys,
      });
      node.playQueueItemID = entry.playQueueItemID;
      out.push(node);
    } catch {
      // skip missing item
    }
  }
  return out;
}

export async function handlePlayQueueCreate(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const uri = ctx.url.searchParams.get('uri') ?? '';
  const directKey = ctx.url.searchParams.get('key') ?? '';
  const ratingKey =
    extractRatingKeyFromUri(uri) ??
    extractRatingKeyFromUri(directKey) ??
    (directKey.replace(/^\/library\/metadata\//, '').trim() || null);

  if (!ratingKey) {
    sendHttpError(res, 400, 'Missing uri or key parameter');
    return;
  }

  const jfId = deps.store.getJellyfinId(ratingKey);
  if (!jfId) {
    sendHttpError(res, 404, 'PlayQueue item not found');
    return;
  }

  const shuffle = ctx.url.searchParams.get('shuffle') === '1';
  let itemRatingKeys: string[] = [];
  let selectedRatingKey = ratingKey;

  if (isLiveId(jfId) || isBiliId(jfId)) {
    const parsed = isBiliId(jfId) ? parseBiliId(jfId) : null;
    if (parsed?.kind === 'page') {
      try {
        const detail = await deps.bilibili.getVideoDetail(parsed.bvid);
        if (detail.pages.length > 1) {
          itemRatingKeys = detail.pages.map((p) =>
            String(deps.store.getOrAssignRatingKey(makeBiliPageId(detail.bvid, p.cid, p.page))),
          );
        } else {
          itemRatingKeys = [selectedRatingKey];
        }
      } catch {
        itemRatingKeys = [selectedRatingKey];
      }
    } else {
      itemRatingKeys = [selectedRatingKey];
    }
  } else {
    const item = await deps.jellyfin.getItem(jfId);
    selectedRatingKey = String(deps.store.getOrAssignRatingKey(item.Id));

    if (item.Type === 'Series') {
      const episodes = await deps.jellyfin.getEpisodes(item.Id);
      if (episodes.length > 0) {
        itemRatingKeys = episodes.map((ep) => String(deps.store.getOrAssignRatingKey(ep.Id)));
        const nextUp = await deps.jellyfin.getNextUpItems(undefined, item.Id, 1);
        if (nextUp[0]) {
          selectedRatingKey = String(deps.store.getOrAssignRatingKey(nextUp[0].Id));
        } else {
          selectedRatingKey = itemRatingKeys[0];
        }
      }
    } else if (item.Type === 'Season') {
      const episodes = await deps.jellyfin.getEpisodes(item.SeriesId ?? item.ParentId ?? item.Id, item.Id);
      itemRatingKeys = episodes.map((ep) => String(deps.store.getOrAssignRatingKey(ep.Id)));
      selectedRatingKey = itemRatingKeys[0] ?? selectedRatingKey;
    } else if (item.Type === 'Episode' && item.SeriesId) {
      // Include surrounding episodes in the series so PS5 auto-plays next episode seamlessly
      try {
        const episodes = await deps.jellyfin.getEpisodes(item.SeriesId);
        if (episodes.length > 0) {
          const allKeys = episodes.map((ep) => String(deps.store.getOrAssignRatingKey(ep.Id)));
          const idx = allKeys.indexOf(selectedRatingKey);
          if (idx >= 0) {
            const start = Math.max(0, idx - 2);
            const end = Math.min(allKeys.length, idx + 30);
            itemRatingKeys = allKeys.slice(start, end);
          } else {
            itemRatingKeys = [selectedRatingKey];
          }
        } else {
          itemRatingKeys = [selectedRatingKey];
        }
      } catch {
        itemRatingKeys = [selectedRatingKey];
      }
    } else {
      itemRatingKeys = [selectedRatingKey];
    }
  }

  if (itemRatingKeys.length === 0) {
    itemRatingKeys = [selectedRatingKey];
  }

  const entries: PlayQueueEntry[] = itemRatingKeys.map((rk) => ({
    playQueueItemID: nextQueueItemId++,
    ratingKey: rk,
  }));

  if (shuffle && entries.length > 1) {
    const selectedIdx = entries.findIndex((e) => e.ratingKey === selectedRatingKey);
    const first = selectedIdx >= 0 ? entries.splice(selectedIdx, 1)[0] : entries.shift()!;
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    entries.unshift(first);
  }

  const selectedIdx = Math.max(
    0,
    entries.findIndex((e) => e.ratingKey === selectedRatingKey),
  );
  const selectedEntry = entries[selectedIdx];
  const queueId = nextQueueId++;
  const st = deps.store.getState();

  const queue: PlayQueue = {
    id: queueId,
    sourceURI: uri || `library://${st.machineIdentifier}/item/${encodeURIComponent(`/library/metadata/${ratingKey}`)}`,
    items: entries,
    selectedItemID: selectedEntry.playQueueItemID,
    selectedOffset: selectedIdx,
    shuffled: shuffle,
    version: 1,
    updatedAt: Date.now(),
  };

  // Prune oldest queues if > 200
  if (queues.size > 200) {
    const oldestKey = queues.keys().next().value;
    if (oldestKey !== undefined) queues.delete(oldestKey);
  }
  queues.set(queueId, queue);

  const metadata = await renderPlayQueue(queue, ctx, deps);
  sendPlex(req, res, {
    size: metadata.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    playQueueID: queue.id,
    playQueueSelectedItemID: queue.selectedItemID,
    playQueueSelectedItemOffset: queue.selectedOffset,
    playQueueSelectedMetadataItemID: selectedEntry.ratingKey,
    playQueueShuffled: queue.shuffled,
    playQueueSourceURI: queue.sourceURI,
    playQueueTotalCount: queue.items.length,
    playQueueVersion: queue.version,
    Metadata: metadata,
  });
}

export async function handlePlayQueueGet(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  queueIdStr: string,
): Promise<void> {
  const queue = queues.get(Number(queueIdStr));
  if (!queue) {
    sendHttpError(res, 404, 'PlayQueue not found');
    return;
  }
  const metadata = await renderPlayQueue(queue, ctx, deps);
  const selectedEntry = queue.items.find((e) => e.playQueueItemID === queue.selectedItemID) ?? queue.items[0];
  sendPlex(req, res, {
    size: metadata.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    playQueueID: queue.id,
    playQueueSelectedItemID: queue.selectedItemID,
    playQueueSelectedItemOffset: queue.selectedOffset,
    playQueueSelectedMetadataItemID: selectedEntry?.ratingKey,
    playQueueShuffled: queue.shuffled,
    playQueueSourceURI: queue.sourceURI,
    playQueueTotalCount: queue.items.length,
    playQueueVersion: queue.version,
    Metadata: metadata,
  });
}

export function handlePlayQueueMutate(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: PlexRequestContext,
  deps: PlexDeps,
  queueIdStr: string,
  action: string,
): Promise<void> {
  const queue = queues.get(Number(queueIdStr));
  if (!queue) {
    sendHttpError(res, 404, 'PlayQueue not found');
    return Promise.resolve();
  }
  if (action === 'shuffle') {
    queue.shuffled = true;
    queue.version++;
  } else if (action === 'unshuffle') {
    queue.shuffled = false;
    queue.version++;
  } else if (action === 'clear') {
    queue.items = [];
    queue.version++;
  }
  queue.updatedAt = Date.now();
  return handlePlayQueueGet(req, res, _ctx, deps, queueIdStr);
}

export function handlePlaylistsEmpty(req: IncomingMessage, res: ServerResponse): void {
  sendPlex(req, res, {
    size: 0,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Metadata: [],
  });
}
