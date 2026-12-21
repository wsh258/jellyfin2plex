import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBiliId, isBiliSection, parseBiliId } from '../../bilibili/ids.js';
import { mapBiliPageToPlex, mapBiliSummaryToPlex } from '../../bilibili/mapper.js';
import { renderWidthFitPoster } from '../../bilibili/poster.js';
import { isLiveId, isLiveSection, parseLiveId } from '../../live/ids.js';
import { mapLiveRoomToPlex } from '../../live/mapper.js';
import type { PlexRequestContext } from '../auth.js';
import { mapJellyfinItemToPlex } from '../mapper.js';
import { classifyClient } from '../playback/decision.js';
import { enrichStrmItemIfNeeded } from '../playback/strmProbe.js';
import { sendHttpError, sendPlex, type PlexNode } from '../serializer.js';
import { PLEX_LIBRARY_IDENTIFIER, type PlexDeps } from '../types.js';

export async function handleMetadata(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  rawKeys: string,
): Promise<void> {
  const keys = rawKeys
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.length === 0) {
    sendHttpError(res, 400, 'Missing metadata key');
    return;
  }

  const includeOnDeck = ctx.url.searchParams.get('includeOnDeck') === '1';
  const includeChildren = ctx.url.searchParams.get('includeChildren') === '1';
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';

  const metadataList: PlexNode[] = [];
  let sectionId: number | undefined;
  let sectionTitle: string | undefined;
  let sectionUUID: string | undefined;

  for (const key of keys) {
    const jfId = deps.store.getJellyfinId(key);
    if (!jfId) continue;
    try {
      if (isLiveId(jfId)) {
        const parsed = parseLiveId(jfId);
        if (!parsed) continue;
        const sec = deps.store.getSections().find((s) => isLiveSection(s));
        if (sec && sectionId === undefined) {
          sectionId = sec.sectionId;
          sectionTitle = sec.title;
          sectionUUID = sec.uuid;
        }
        const detail = await deps.live.getRoomDetail(parsed.platform, parsed.roomId);
        if (keys.length === 1 && detail.status !== false) {
          deps.live.prefetchStreams(parsed.platform, parsed.roomId);
        }
        metadataList.push(
          mapLiveRoomToPlex(detail, deps.store, sec, {
            includeMedia: true,
            introduction: detail.introduction,
          }),
        );
        continue;
      }
      if (isBiliId(jfId)) {
        const parsed = parseBiliId(jfId);
        if (!parsed) continue;
        const sec = deps.store.getSections().find((s) => isBiliSection(s));
        if (sec && sectionId === undefined) {
          sectionId = sec.sectionId;
          sectionTitle = sec.title;
          sectionUUID = sec.uuid;
        }
        const detail = await deps.bilibili.getVideoDetail(parsed.bvid);
        const page =
          parsed.kind === 'page'
            ? detail.pages.find((p) => p.cid === parsed.cid || p.page === parsed.page) ??
              detail.pages[0] ?? {
                cid: parsed.cid,
                page: parsed.page,
                part: `P${parsed.page}`,
                durationSec: detail.durationSec,
              }
            : undefined;
        const cid = parsed.kind === 'page' ? parsed.cid : detail.cid || detail.pages[0]?.cid || 0;
        const subtitles = cid > 0 ? await deps.bilibili.getSubtitles(detail.bvid, cid).catch(() => []) : [];
        const selectedSubtitleIndex = deps.store.getTrackSelection(key).subtitleStreamIndex;
        if (parsed.kind === 'page' && page) {
          metadataList.push(
            mapBiliPageToPlex(detail, page, deps.store, sec, {
              includeMedia: true,
              subtitles,
              selectedSubtitleIndex,
            }),
          );
        } else {
          metadataList.push(
            mapBiliSummaryToPlex(detail, deps.store, sec, {
              includeMedia: true,
              width: detail.dimension?.width,
              height: detail.dimension?.height,
              subtitles,
              selectedSubtitleIndex,
            }),
          );
        }
        continue;
      }
      const rawItem = await deps.jellyfin.getItem(jfId);
      const item =
        keys.length === 1 ? (await enrichStrmItemIfNeeded(rawItem, deps.config.dataDir)).item : rawItem;
      const sec = await deps.jellyfin.findSectionForItem(item);
      if (sec && sectionId === undefined) {
        sectionId = sec.sectionId;
        sectionTitle = sec.title;
        sectionUUID = sec.uuid;
      }
      const node = mapJellyfinItemToPlex(item, deps.store, sec, {
        includeMedia: true,
        includeFullStreams: true,
        includeDetails: true,
        exposeEmbeddedSubtitleKeys,
      });

      if (includeOnDeck && item.Type === 'Series') {
        const nextUp = await deps.jellyfin.getNextUpItems(undefined, item.Id, 1);
        if (nextUp[0]) {
          node.OnDeck = {
            Metadata: [mapJellyfinItemToPlex(nextUp[0], deps.store, sec, { exposeEmbeddedSubtitleKeys })],
          };
        }
      }

      if (includeChildren && (item.Type === 'Series' || item.Type === 'Season')) {
        const children =
          item.Type === 'Series'
            ? await deps.jellyfin.getSeasons(item.Id)
            : await deps.jellyfin.getEpisodes(item.SeriesId ?? item.ParentId ?? item.Id, item.Id);
        node.Children = {
          size: children.length,
          Metadata: children.map((c) => mapJellyfinItemToPlex(c, deps.store, sec, { exposeEmbeddedSubtitleKeys })),
        };
      }

      metadataList.push(node);
    } catch {
      // skip missing item
    }
  }

  if (metadataList.length === 0) {
    sendHttpError(res, 404, 'Metadata not found');
    return;
  }

  sendPlex(req, res, {
    size: metadataList.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    librarySectionID: sectionId,
    librarySectionTitle: sectionTitle,
    librarySectionUUID: sectionUUID,
    Metadata: metadataList,
  });
}

export async function handleMetadataChildren(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  key: string,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const jfId = deps.store.getJellyfinId(key);
  if (!jfId) {
    sendHttpError(res, 404, 'Item not found');
    return;
  }
  const parent = await deps.jellyfin.getItem(jfId);
  const sec = await deps.jellyfin.findSectionForItem(parent);

  let children;
  if (parent.Type === 'Series') {
    children = await deps.jellyfin.getSeasons(parent.Id);
    if (children.length === 0) {
      children = await deps.jellyfin.getEpisodes(parent.Id);
    }
  } else if (parent.Type === 'Season') {
    children = await deps.jellyfin.getEpisodes(parent.SeriesId ?? parent.ParentId ?? parent.Id, parent.Id);
  } else {
    children = (await deps.jellyfin.getItemsByParent(parent.Id)).Items ?? [];
  }

  const metadata = children.map((c) => mapJellyfinItemToPlex(c, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
  sendPlex(req, res, {
    size: metadata.length,
    allowSync: false,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    key: String(key),
    librarySectionID: sec?.sectionId,
    librarySectionTitle: sec?.title,
    parentIndex: parent.IndexNumber,
    parentTitle: parent.Name,
    Metadata: metadata,
  });
}

export async function handleMetadataAllLeaves(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  key: string,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const jfId = deps.store.getJellyfinId(key);
  if (!jfId) {
    sendHttpError(res, 404, 'Item not found');
    return;
  }
  const parent = await deps.jellyfin.getItem(jfId);
  const sec = await deps.jellyfin.findSectionForItem(parent);
  const seriesId = parent.Type === 'Series' ? parent.Id : parent.SeriesId ?? parent.Id;
  const seasonId = parent.Type === 'Season' ? parent.Id : undefined;
  const episodes = await deps.jellyfin.getEpisodes(seriesId, seasonId);
  const metadata = episodes.map((ep) => mapJellyfinItemToPlex(ep, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
  sendPlex(req, res, {
    size: metadata.length,
    allowSync: false,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    key: String(key),
    librarySectionID: sec?.sectionId,
    librarySectionTitle: sec?.title,
    parentTitle: parent.Name,
    Metadata: metadata,
  });
}

export async function handleMetadataRelated(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  key: string,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const jfId = deps.store.getJellyfinId(key);
  if (!jfId) {
    sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER });
    return;
  }
  if (isLiveId(jfId)) {
    const parsed = parseLiveId(jfId);
    if (!parsed) {
      sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER });
      return;
    }
    const sec = deps.store.getSections().find((s) => isLiveSection(s));
    const rooms = await deps.live.getRecommend(parsed.platform, 1, 16).catch(() => []);
    const rel = rooms.filter((r) => r.roomId !== parsed.roomId).map((r) => mapLiveRoomToPlex(r, deps.store, sec));
    sendPlex(req, res, {
      size: rel.length > 0 ? 1 : 0,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      Hub:
        rel.length > 0
          ? [
              {
                title: '同平台热门直播',
                type: 'movie',
                hubIdentifier: 'movie.similar',
                context: 'hub.movie.similar',
                size: rel.length,
                more: false,
                Metadata: rel,
              },
            ]
          : [],
    });
    return;
  }
  if (isBiliId(jfId)) {
    const parsed = parseBiliId(jfId);
    if (!parsed) {
      sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER });
      return;
    }
    const sec = deps.store.getSections().find((s) => isBiliSection(s));
    const hubs: PlexNode[] = [];
    const [detailRes, relatedRes] = await Promise.allSettled([
      deps.bilibili.getVideoDetail(parsed.bvid),
      deps.bilibili.getRelatedVideos(parsed.bvid, 16),
    ]);
    if (detailRes.status === 'fulfilled' && detailRes.value.pages.length > 1) {
      const detail = detailRes.value;
      const pageNodes = detail.pages.map((p) => mapBiliPageToPlex(detail, p, deps.store, sec));
      hubs.push({
        title: `分P选集 (${pageNodes.length})`,
        type: 'movie',
        hubIdentifier: 'bilibili.pages',
        context: 'hub.movie.similar',
        size: pageNodes.length,
        more: false,
        Metadata: pageNodes,
      });
    }
    if (relatedRes.status === 'fulfilled' && relatedRes.value.length > 0) {
      const relNodes = relatedRes.value.map((v) => mapBiliSummaryToPlex(v, deps.store, sec));
      hubs.push({
        title: '相关推荐',
        type: 'movie',
        hubIdentifier: 'movie.similar',
        context: 'hub.movie.similar',
        size: relNodes.length,
        more: false,
        Metadata: relNodes,
      });
    }
    sendPlex(req, res, {
      size: hubs.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      Hub: hubs,
    });
    return;
  }
  const similar = await deps.jellyfin.getSimilarItems(jfId, 16);
  const metadata = await Promise.all(
    similar.map(async (item) => {
      const sec = await deps.jellyfin.findSectionForItem(item);
      return mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys });
    }),
  );
  if (metadata.length === 0) {
    sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER });
    return;
  }
  sendPlex(req, res, {
    size: 1,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Hub: [
      {
        title: '相似推荐',
        type: metadata[0].type,
        hubIdentifier: 'movie.similar',
        context: 'hub.movie.similar',
        size: metadata.length,
        more: false,
        Metadata: metadata,
      },
    ],
  });
}

async function proxyImage(
  req: IncomingMessage,
  res: ServerResponse,
  targetUrl: string,
  headers?: Record<string, string>,
): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const upstream = await fetch(targetUrl, { headers, signal: controller.signal }).finally(() => clearTimeout(timer));
    if (!upstream.ok) {
      sendHttpError(res, upstream.status === 404 ? 404 : 502);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', upstream.headers.get('content-type') ?? 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch {
    sendHttpError(res, 502, 'Image proxy failed');
  }
}

export async function handleMetadataImage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PlexDeps,
  key: string,
  element: string,
  maxWidth?: number,
  maxHeight?: number,
): Promise<void> {
  const jfId = deps.store.getJellyfinId(key);
  if (!jfId) {
    sendHttpError(res, 404);
    return;
  }
  if (isLiveId(jfId)) {
    const parsed = parseLiveId(jfId);
    if (!parsed) {
      sendHttpError(res, 404);
      return;
    }
    let cover = deps.live.getCachedSummary(parsed.platform, parsed.roomId)?.cover ?? '';
    if (!cover) {
      try {
        cover = (await deps.live.getRoomDetail(parsed.platform, parsed.roomId)).cover;
      } catch {
        cover = '';
      }
    }
    if (!cover) {
      sendHttpError(res, 404);
      return;
    }
    const el = element.toLowerCase();
    const wantsPortraitPoster =
      el !== 'art' && el !== 'background' && !(maxWidth && maxHeight && maxWidth > maxHeight);
    if (wantsPortraitPoster) {
      try {
        const rendered = await renderWidthFitPoster(cover, {}, { width: maxWidth, height: maxHeight });
        res.statusCode = 200;
        res.setHeader('Content-Type', rendered.contentType);
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Content-Length', rendered.buffer.length);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(rendered.buffer);
        return;
      } catch {
        // fallback to raw image proxy below
      }
    }
    await proxyImage(req, res, cover);
    return;
  }
  if (isBiliId(jfId)) {
    const parsed = parseBiliId(jfId);
    if (!parsed) {
      sendHttpError(res, 404);
      return;
    }
    let pic = deps.bilibili.getCachedSummary(parsed.bvid)?.pic;
    if (!pic) {
      try {
        pic = (await deps.bilibili.getVideoDetail(parsed.bvid)).pic;
      } catch {
        pic = '';
      }
    }
    if (!pic) {
      sendHttpError(res, 404);
      return;
    }
    const el = element.toLowerCase();
    const wantsPortraitPoster =
      el !== 'art' && el !== 'background' && !(maxWidth && maxHeight && maxWidth > maxHeight);
    if (wantsPortraitPoster) {
      try {
        const rendered = await renderWidthFitPoster(pic, deps.bilibili.getMediaHeaders(), {
          width: maxWidth,
          height: maxHeight,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', rendered.contentType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('Content-Length', rendered.buffer.length);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(rendered.buffer);
        return;
      } catch {
        // fallback to raw image proxy below
      }
    }
    await proxyImage(req, res, pic, deps.bilibili.getMediaHeaders());
    return;
  }
  const el = element.toLowerCase();
  const imageType =
    el === 'art' || el === 'background'
      ? 'Backdrop'
      : el === 'clearlogo' || el === 'logo'
        ? 'Logo'
        : el === 'banner'
          ? 'Banner'
          : 'Primary';

  const url = deps.jellyfin.buildUrl(
    `/Items/${encodeURIComponent(jfId)}/Images/${imageType}`,
    {
      maxWidth: maxWidth && maxWidth > 0 ? Math.min(maxWidth, 2560) : undefined,
      maxHeight: maxHeight && maxHeight > 0 ? Math.min(maxHeight, 2560) : undefined,
      quality: 90,
    },
    true,
  );
  await proxyImage(req, res, url);
}

export async function handlePhotoTranscode(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const rawUrl = ctx.url.searchParams.get('url') ?? '';
  const width = Number.parseInt(ctx.url.searchParams.get('width') ?? '', 10) || undefined;
  const height = Number.parseInt(ctx.url.searchParams.get('height') ?? '', 10) || undefined;

  if (!rawUrl) {
    sendHttpError(res, 400, 'Missing url parameter');
    return;
  }

  let parsedPath = rawUrl;
  try {
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
      const u = new URL(rawUrl);
      parsedPath = u.pathname;
    }
  } catch {
    // keep rawUrl
  }

  const m = parsedPath.match(/\/library\/metadata\/([^/]+)\/([^/]+)/i);
  if (m) {
    await handleMetadataImage(req, res, deps, m[1], m[2], width, height);
    return;
  }
  const secMatch = parsedPath.match(/\/library\/sections\/(\d+)\/(thumb|art)/i);
  if (secMatch) {
    const sec = deps.store.getSectionById(secMatch[1]);
    if (sec && isLiveSection(sec)) {
      const sample = await deps.live.getCombinedRecommend(1, 1).catch(() => []);
      if (sample[0]?.cover) {
        const isArt = secMatch[2].toLowerCase() === 'art';
        if (!isArt) {
          try {
            const rendered = await renderWidthFitPoster(sample[0].cover, {}, { width, height });
            res.statusCode = 200;
            res.setHeader('Content-Type', rendered.contentType);
            res.setHeader('Cache-Control', 'public, max-age=300');
            res.setHeader('Content-Length', rendered.buffer.length);
            if (req.method === 'HEAD') {
              res.end();
              return;
            }
            res.end(rendered.buffer);
            return;
          } catch {
            // fallback
          }
        }
        await proxyImage(req, res, sample[0].cover);
        return;
      }
    } else if (sec && isBiliSection(sec)) {
      const sample = await deps.bilibili.getRecommendFeed(1).catch(() => []);
      if (sample[0]?.pic) {
        const isArt = secMatch[2].toLowerCase() === 'art';
        if (!isArt) {
          try {
            const rendered = await renderWidthFitPoster(sample[0].pic, deps.bilibili.getMediaHeaders(), {
              width,
              height,
            });
            res.statusCode = 200;
            res.setHeader('Content-Type', rendered.contentType);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.setHeader('Content-Length', rendered.buffer.length);
            if (req.method === 'HEAD') {
              res.end();
              return;
            }
            res.end(rendered.buffer);
            return;
          } catch {
            // fallback
          }
        }
        await proxyImage(req, res, sample[0].pic, deps.bilibili.getMediaHeaders());
        return;
      }
    } else if (sec) {
      const sample = await deps.jellyfin.getSectionItems(sec, { limit: 1 });
      const first = sample.Items?.[0];
      if (first) {
        const imgType = secMatch[2].toLowerCase() === 'art' ? 'Backdrop' : 'Primary';
        const jfUrl = deps.jellyfin.buildUrl(
          `/Items/${first.Id}/Images/${imgType}`,
          { maxWidth: width, maxHeight: height, quality: 90 },
          true,
        );
        await proxyImage(req, res, jfUrl);
        return;
      }
    }
  }
  sendHttpError(res, 404, 'Unsupported photo transcode url');
}
