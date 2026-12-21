import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBiliSection } from '../../bilibili/ids.js';
import { mapBiliSummaryToPlex } from '../../bilibili/mapper.js';
import { renderWidthFitPoster } from '../../bilibili/poster.js';
import type { BiliVideoSummary } from '../../bilibili/types.js';
import { isLiveSection } from '../../live/ids.js';
import { mapLiveRoomToPlex } from '../../live/mapper.js';
import { createLogger } from '../../logger.js';

const LIVE_CATEGORIES: ReadonlyArray<{ key: string; title: string }> = [
  { key: 'live_favorites', title: '我的关注（正在直播）' },
  { key: 'live_douyu', title: '斗鱼热门' },
  { key: 'live_huya', title: '虎牙热门' },
  { key: 'live_douyin', title: '抖音热门' },
  { key: 'live_douyu_lol', title: '斗鱼 · 英雄联盟' },
  { key: 'live_douyu_hs', title: '斗鱼 · 炉石传说' },
  { key: 'live_huya_lol', title: '虎牙 · 英雄联盟' },
  { key: 'live_huya_wzry', title: '虎牙 · 王者荣耀' },
  { key: 'live_huya_console', title: '虎牙 · 主机游戏' },
  { key: 'live_douyin_game', title: '抖音 · 游戏直播' },
];
import type { VirtualSection } from '../../store.js';
import type { PlexRequestContext } from '../auth.js';
import { mapJellyfinItemToPlex, mapSectionToPlexDirectory } from '../mapper.js';
import { classifyClient } from '../playback/decision.js';
import { sendHttpError, sendPlex, type PlexNode } from '../serializer.js';
import { PLEX_LIBRARY_IDENTIFIER, type PlexDeps } from '../types.js';

const log = createLogger('library');

const BILI_CATEGORIES: ReadonlyArray<{ key: string; title: string; rid?: number }> = [
  { key: 'bili_rcmd_fresh', title: '刷新首页推荐（换一换）' },
  { key: 'bili_dynamic_fresh', title: '刷新关注动态' },
  { key: 'bili_rcmd', title: '首页推荐' },
  { key: 'bili_dynamic', title: '关注动态' },
  { key: 'bili_popular', title: '综合热门' },
  { key: 'bili_fav', title: '我的收藏夹' },
  { key: 'bili_toview', title: '稍后再看' },
  { key: 'bili_history', title: '观看历史' },
  { key: 'bili_rid_1', title: '动画', rid: 1 },
  { key: 'bili_rid_3', title: '音乐', rid: 3 },
  { key: 'bili_rid_4', title: '游戏', rid: 4 },
  { key: 'bili_rid_36', title: '知识', rid: 36 },
  { key: 'bili_rid_188', title: '科技', rid: 188 },
  { key: 'bili_rid_160', title: '生活', rid: 160 },
  { key: 'bili_rid_181', title: '影视', rid: 181 },
];

async function fetchBiliCategoryItems(
  deps: PlexDeps,
  rawCatKey: string,
  startIndex: number,
  limit: number,
): Promise<{ items: BiliVideoSummary[]; totalSize: number }> {
  const catKey = rawCatKey.startsWith('bili_') ? rawCatKey.slice(5) : rawCatKey;
  switch (catKey) {
    case 'rcmd_fresh':
    case 'rcmd': {
      const items = await deps.bilibili.getRecommendFeed(limit, { force: true });
      return { items, totalSize: Math.min(400, startIndex + items.length + limit) };
    }
    case 'dynamic_fresh':
    case 'dynamic': {
      const force = catKey === 'dynamic_fresh' || startIndex === 0;
      const page = await deps.bilibili.getDynamicFeedPage(startIndex, limit, force);
      return {
        items: page.items,
        totalSize: page.hasMore ? startIndex + page.items.length + limit : startIndex + page.items.length,
      };
    }
    case 'popular': {
      const items = await deps.bilibili.getPopularFeed(Math.floor(startIndex / limit) + 1, limit);
      return { items, totalSize: Math.min(200, startIndex + items.length + limit) };
    }
    case 'fav': {
      const res = await deps.bilibili.getFavoriteFeed(Math.floor(startIndex / limit) + 1, limit, {
        force: startIndex === 0,
      });
      return {
        items: res.items,
        totalSize: res.hasMore ? startIndex + res.items.length + limit : startIndex + res.items.length,
      };
    }
    case 'toview': {
      const items = await deps.bilibili.getToViewFeed(limit, { force: startIndex === 0 });
      return { items, totalSize: items.length };
    }
    case 'history': {
      const items = await deps.bilibili.getHistoryFeed(limit, { force: startIndex === 0 });
      return { items, totalSize: items.length };
    }
    default: {
      const m = catKey.match(/^rid[:_](\d+)$/);
      if (m) {
        const items = await deps.bilibili.getRegionFeed(Number(m[1]), limit);
        return { items, totalSize: items.length };
      }
      const byTitle = BILI_CATEGORIES.find((c) => c.title === rawCatKey || c.key === rawCatKey);
      if (byTitle && byTitle.key !== rawCatKey) {
        return fetchBiliCategoryItems(deps, byTitle.key, startIndex, limit);
      }
      const items = await deps.bilibili.getRecommendFeed(limit, { force: true });
      return { items, totalSize: Math.min(400, startIndex + items.length + limit) };
    }
  }
}

function mapSortParam(raw?: string): { sortBy: string; sortOrder: 'Ascending' | 'Descending' } {
  if (!raw) return { sortBy: 'SortName', sortOrder: 'Ascending' };
  const [field, dir] = raw.split(':');
  const sortOrder: 'Ascending' | 'Descending' = dir === 'desc' ? 'Descending' : 'Ascending';
  switch (field) {
    case 'addedAt':
      return { sortBy: 'DateCreated,SortName', sortOrder: dir ? sortOrder : 'Descending' };
    case 'originallyAvailableAt':
    case 'year':
      return { sortBy: 'PremiereDate,SortName', sortOrder: dir ? sortOrder : 'Descending' };
    case 'rating':
    case 'audienceRating':
      return { sortBy: 'CommunityRating,SortName', sortOrder: dir ? sortOrder : 'Descending' };
    case 'lastViewedAt':
      return { sortBy: 'DatePlayed,SortName', sortOrder: dir ? sortOrder : 'Descending' };
    case 'duration':
      return { sortBy: 'Runtime,SortName', sortOrder };
    case 'random':
      return { sortBy: 'Random', sortOrder: 'Ascending' };
    case 'titleSort':
    default:
      return { sortBy: 'SortName', sortOrder };
  }
}

export async function handleSections(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const sections = await deps.jellyfin.refreshSections(false);
  const nowSec = Math.floor(Date.now() / 1000);
  sendPlex(req, res, {
    size: sections.length,
    allowSync: false,
    title1: 'Plex Library',
    Directory: sections.map((s) => mapSectionToPlexDirectory(s, nowSec)),
  });
}

export async function handleSectionDetail(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: PlexRequestContext,
  deps: PlexDeps,
  sectionId: string,
): Promise<void> {
  await deps.jellyfin.refreshSections(false);
  const sec = deps.store.getSectionById(sectionId);
  if (!sec) {
    sendHttpError(res, 404, 'Section not found');
    return;
  }
  const dirs: PlexNode[] = isLiveSection(sec)
    ? [
        { key: 'all', title: '全平台热门' },
        { key: 'onDeck', title: '我的关注' },
        { key: 'recentlyAdded', title: '斗鱼/虎牙/抖音' },
        { key: 'genre', secondary: true, title: '平台与分区' },
      ]
    : isBiliSection(sec)
    ? [
        { key: 'all', title: '全部推荐' },
        { key: 'recentlyAdded', title: '综合热门' },
        { key: 'onDeck', title: '观看历史' },
        { key: 'genre', secondary: true, title: '分区浏览' },
      ]
    : [
        { key: 'all', title: 'All' },
        { key: 'unwatched', title: 'Unwatched' },
        { key: 'newest', title: 'Recently Released' },
        { key: 'recentlyAdded', title: 'Recently Added' },
        { key: 'recentlyViewed', title: 'Recently Viewed' },
        { key: 'onDeck', title: 'On Deck' },
        { key: 'genre', secondary: true, title: 'By Genre' },
        { key: 'year', secondary: true, title: 'By Year' },
        { key: 'firstCharacter', secondary: true, title: 'By First Letter' },
        { key: 'collections', title: 'Collections' },
      ];
  sendPlex(req, res, {
    size: dirs.length,
    allowSync: false,
    art: `/library/sections/${sec.sectionId}/art`,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    librarySectionID: sec.sectionId,
    thumb: `/library/sections/${sec.sectionId}/thumb`,
    title1: sec.title,
    viewGroup: 'secondary',
    Directory: dirs,
  });
}

export async function handleSectionItems(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  sectionId: string,
  sub: string,
  subKey?: string,
): Promise<void> {
  await deps.jellyfin.refreshSections(false);
  const sec = deps.store.getSectionById(sectionId);
  if (!sec) {
    sendHttpError(res, 404, 'Section not found');
    return;
  }

  if (isLiveSection(sec)) {
    if (sub === 'sorts') {
      const sorts: PlexNode[] = [
        { title: '全平台综合热门', key: 'random', defaultDirection: 'desc', active: true },
        { title: '我的关注（刷新）', key: 'addedAt', defaultDirection: 'desc' },
        { title: '斗鱼热门（刷新）', key: 'audienceRating', defaultDirection: 'desc' },
        { title: '虎牙热门（刷新）', key: 'titleSort', defaultDirection: 'desc' },
        { title: '抖音热门（刷新）', key: 'originallyAvailableAt', defaultDirection: 'desc' },
      ];
      sendPlex(req, res, { size: sorts.length, Directory: sorts });
      return;
    }
    if (sub === 'filters') {
      sendPlex(req, res, {
        size: 1,
        Directory: [
          {
            filter: 'genre',
            filterType: 'string',
            key: `/library/sections/${sec.sectionId}/genre`,
            title: '平台与分区',
            type: 'filter',
          },
        ],
      });
      return;
    }
    if (sub === 'prefs') {
      sendPlex(req, res, { size: 0, Setting: [] });
      return;
    }
    if (sub === 'collections' || sub === 'collection') {
      sendPlex(req, res, {
        size: 0,
        identifier: PLEX_LIBRARY_IDENTIFIER,
        librarySectionID: sec.sectionId,
        librarySectionTitle: sec.title,
        librarySectionUUID: sec.uuid,
      });
      return;
    }
    if ((sub === 'genre' && !subKey) || sub === 'categories') {
      sendPlex(req, res, {
        size: LIVE_CATEGORIES.length,
        identifier: PLEX_LIBRARY_IDENTIFIER,
        librarySectionID: sec.sectionId,
        librarySectionTitle: sec.title,
        viewGroup: 'secondary',
        Directory: LIVE_CATEGORIES.map((c) => ({
          type: 'genre',
          fastKey: `/library/sections/${sec.sectionId}/all?genre=${c.key}`,
          key: c.key,
          title: c.title,
        })),
      });
      return;
    }

    const limit = ctx.containerSize > 0 ? Math.min(ctx.containerSize, 40) : 24;
    const startIndex = ctx.containerStart > 0 ? ctx.containerStart : 0;
    const page = Math.floor(startIndex / limit) + 1;
    const searchTerm = (ctx.url.searchParams.get('title') ?? ctx.url.searchParams.get('query') ?? '').trim();
    const genreKey =
      sub === 'genre' && subKey
        ? decodeURIComponent(subKey)
        : ctx.url.searchParams.get('genre') ?? '';
    const sortField = (ctx.url.searchParams.get('sort') ?? '').split(':')[0];

    let rooms;
    if (searchTerm) {
      rooms = await deps.live.searchAll(searchTerm, limit);
    } else if (genreKey) {
      rooms = await deps.live.getCategory(genreKey, page, limit);
    } else if (sub === 'onDeck' || sub === 'recentlyViewed' || sortField === 'addedAt') {
      rooms = await deps.live.getLiveFavorites(true);
    } else if (sortField === 'audienceRating') {
      rooms = await deps.live.getRecommend('douyu', page, limit);
    } else if (sortField === 'titleSort') {
      rooms = await deps.live.getRecommend('huya', page, limit);
    } else if (sortField === 'originallyAvailableAt') {
      rooms = await deps.live.getRecommend('douyin', page, limit);
    } else {
      rooms = await deps.live.getCombinedRecommend(page, limit);
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const metadata = rooms.map((r) => mapLiveRoomToPlex(r, deps.store, sec));
    sendPlex(req, res, {
      size: metadata.length,
      totalSize: genreKey === 'live_favorites' || searchTerm ? metadata.length : Math.min(200, startIndex + metadata.length + limit),
      offset: startIndex,
      allowSync: false,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
      title1: sec.title,
      viewGroup: 'movie',
      Metadata: metadata,
    });
    return;
  }

  if (isBiliSection(sec)) {
    if (sub === 'sorts') {
      const loggedIn = deps.bilibili.isLoggedIn();
      const sorts: PlexNode[] = [
        { title: '换一换（刷新推荐）', key: 'random', defaultDirection: 'desc', active: true },
        ...(loggedIn ? [{ title: '关注动态（最新）', key: 'addedAt', defaultDirection: 'desc' }] : []),
        { title: '综合热门', key: 'audienceRating', defaultDirection: 'desc' },
        ...(loggedIn
          ? [
              { title: '观看历史', key: 'lastViewedAt', defaultDirection: 'desc' },
              { title: '稍后再看', key: 'originallyAvailableAt', defaultDirection: 'desc' },
            ]
          : []),
      ];
      sendPlex(req, res, { size: sorts.length, Directory: sorts });
      return;
    }
    if (sub === 'filters') {
      sendPlex(req, res, {
        size: 1,
        Directory: [
          {
            filter: 'genre',
            filterType: 'string',
            key: `/library/sections/${sec.sectionId}/genre`,
            title: '分区',
            type: 'filter',
          },
        ],
      });
      return;
    }
    if (sub === 'prefs') {
      sendPlex(req, res, { size: 0, Setting: [] });
      return;
    }
    if (sub === 'collections' || sub === 'collection') {
      sendPlex(req, res, {
        size: 0,
        identifier: PLEX_LIBRARY_IDENTIFIER,
        librarySectionID: sec.sectionId,
        librarySectionTitle: sec.title,
        librarySectionUUID: sec.uuid,
      });
      return;
    }
    if ((sub === 'genre' && !subKey) || sub === 'categories') {
      const cats = deps.bilibili.isLoggedIn()
        ? BILI_CATEGORIES
        : BILI_CATEGORIES.filter(
            (c) =>
              c.key !== 'bili_dynamic' &&
              c.key !== 'bili_dynamic_fresh' &&
              c.key !== 'bili_toview' &&
              c.key !== 'bili_history',
          );
      if (sub === 'categories') {
        log.info('Served Bilibili categories', {
          client: ctx.product || ctx.platform || undefined,
          query: ctx.url.search || undefined,
          count: cats.length,
        });
      }
      sendPlex(req, res, {
        size: cats.length,
        identifier: PLEX_LIBRARY_IDENTIFIER,
        librarySectionID: sec.sectionId,
        librarySectionTitle: sec.title,
        viewGroup: 'secondary',
        Directory: cats.map((c) => ({
          type: 'genre',
          fastKey: `/library/sections/${sec.sectionId}/all?genre=${c.key}`,
          key: c.key,
          title: c.title,
        })),
      });
      return;
    }

    const limit = ctx.containerSize > 0 ? Math.min(ctx.containerSize, 40) : 24;
    const startIndex = ctx.containerStart > 0 ? ctx.containerStart : 0;
    const searchTerm = (ctx.url.searchParams.get('title') ?? ctx.url.searchParams.get('query') ?? '').trim();
    const genreKey =
      sub === 'genre' && subKey
        ? decodeURIComponent(subKey)
        : ctx.url.searchParams.get('genre') ?? '';
    const sortField = (ctx.url.searchParams.get('sort') ?? '').split(':')[0];

    let items: BiliVideoSummary[];
    let totalSize: number;
    if (searchTerm) {
      items = await deps.bilibili.searchVideos(searchTerm, limit);
      totalSize = items.length;
    } else if (genreKey) {
      const pageRes = await fetchBiliCategoryItems(deps, genreKey, startIndex, limit);
      items = pageRes.items;
      totalSize = pageRes.totalSize;
    } else if (sub === 'onDeck' || sub === 'recentlyViewed') {
      items = deps.bilibili.isLoggedIn()
        ? await deps.bilibili.getHistoryFeed(limit, { force: startIndex === 0 })
        : await deps.bilibili.getRecommendFeed(limit, { force: true });
      totalSize = items.length;
    } else if (sub === 'recentlyAdded' || sub === 'newest') {
      items = await deps.bilibili.getPopularFeed(Math.floor(startIndex / limit) + 1, limit);
      totalSize = Math.min(200, startIndex + items.length + limit);
    } else if (sortField === 'addedAt') {
      const pageRes = await deps.bilibili.getDynamicFeedPage(startIndex, limit, startIndex === 0);
      items = pageRes.items;
      totalSize = pageRes.hasMore ? startIndex + pageRes.items.length + limit : startIndex + pageRes.items.length;
    } else if (sortField === 'audienceRating') {
      items = await deps.bilibili.getPopularFeed(Math.floor(startIndex / limit) + 1, limit);
      totalSize = Math.min(200, startIndex + items.length + limit);
    } else if (sortField === 'lastViewedAt') {
      items = await deps.bilibili.getHistoryFeed(limit, { force: true });
      totalSize = items.length;
    } else if (sortField === 'originallyAvailableAt') {
      items = await deps.bilibili.getToViewFeed(limit, { force: true });
      totalSize = items.length;
    } else {
      items = await deps.bilibili.getRecommendFeed(limit, { force: true });
      totalSize = Math.min(400, startIndex + items.length + limit);
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const metadata = items.map((item) => mapBiliSummaryToPlex(item, deps.store, sec));
    log.info('Served Bilibili list', {
      sub,
      subKey,
      genreKey: genreKey || undefined,
      sortField: sortField || undefined,
      startIndex,
      count: metadata.length,
      client: ctx.product || ctx.platform || undefined,
    });
    sendPlex(req, res, {
      size: metadata.length,
      totalSize,
      offset: startIndex,
      allowSync: false,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
      title1: sec.title,
      viewGroup: 'movie',
      Metadata: metadata,
    });
    return;
  }

  if (sub === 'sorts') {
    const sorts: PlexNode[] = [
      { title: 'Title', key: 'titleSort', defaultDirection: 'asc', active: true },
      { title: 'Year', key: 'year', defaultDirection: 'desc' },
      { title: 'Release Date', key: 'originallyAvailableAt', defaultDirection: 'desc' },
      { title: 'Rating', key: 'audienceRating', defaultDirection: 'desc' },
      { title: 'Date Added', key: 'addedAt', defaultDirection: 'desc' },
      { title: 'Date Viewed', key: 'lastViewedAt', defaultDirection: 'desc' },
    ];
    sendPlex(req, res, { size: sorts.length, Directory: sorts });
    return;
  }

  if (sub === 'filters') {
    const filters: PlexNode[] = [
      { filter: 'genre', filterType: 'string', key: `/library/sections/${sec.sectionId}/genre`, title: 'Genre', type: 'filter' },
      { filter: 'year', filterType: 'integer', key: `/library/sections/${sec.sectionId}/year`, title: 'Year', type: 'filter' },
      { filter: 'unwatched', filterType: 'boolean', key: `/library/sections/${sec.sectionId}/all?unwatched=1`, title: 'Unwatched', type: 'filter' },
    ];
    sendPlex(req, res, { size: filters.length, Directory: filters });
    return;
  }

  if (sub === 'prefs') {
    sendPlex(req, res, { size: 0, Setting: [] });
    return;
  }

  if (sub === 'collections' || sub === 'collection' || sub === 'categories') {
    sendPlex(req, res, {
      size: 0,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
    });
    return;
  }

  if (sub === 'genre' && !subKey) {
    const genres = await deps.jellyfin.getGenres(sec);
    sendPlex(req, res, {
      size: genres.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      viewGroup: 'secondary',
      Directory: genres.map((g) => ({
        fastKey: `/library/sections/${sec.sectionId}/all?genre=${encodeURIComponent(g.Name)}`,
        key: encodeURIComponent(g.Name),
        title: g.Name,
      })),
    });
    return;
  }

  if (sub === 'year' && !subKey) {
    const all = await deps.jellyfin.getSectionItems(sec, { limit: 1000 });
    const years = Array.from(
      new Set((all.Items ?? []).map((i) => i.ProductionYear).filter((y): y is number => Boolean(y))),
    ).sort((a, b) => b - a);
    sendPlex(req, res, {
      size: years.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      viewGroup: 'secondary',
      Directory: years.map((y) => ({
        fastKey: `/library/sections/${sec.sectionId}/all?year=${y}`,
        key: String(y),
        title: String(y),
      })),
    });
    return;
  }

  if (sub === 'firstCharacter' && !subKey) {
    const letters = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];
    sendPlex(req, res, {
      size: letters.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      viewGroup: 'secondary',
      Directory: letters.map((l) => ({
        fastKey: `/library/sections/${sec.sectionId}/all?nameStartsWith=${encodeURIComponent(l)}`,
        key: encodeURIComponent(l),
        title: l,
      })),
    });
    return;
  }

  if (sub === 'onDeck') {
    const items =
      sec.type === 'show'
        ? [
            ...(await deps.jellyfin.getResumeItems(sec.libraryId, 'Video', 20)),
            ...(await deps.jellyfin.getNextUpItems(sec.libraryId, undefined, 20)),
          ]
        : await deps.jellyfin.getResumeItems(sec.libraryId, 'Video', 20);
    const seen = new Set<string>();
    const dedup = items.filter((i) => {
      if (seen.has(i.Id)) return false;
      seen.add(i.Id);
      return true;
    });
    const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
    const metadata = dedup.map((item) => mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
    sendPlex(req, res, {
      size: metadata.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
      Metadata: metadata,
    });
    return;
  }

  if (sub === 'recentlyAdded' || sub === 'newest') {
    const limit = ctx.containerSize > 0 ? ctx.containerSize : 40;
    const items = await deps.jellyfin.getLatestItems(sec, limit);
    const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
    const metadata = items.map((item) => mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
    sendPlex(req, res, {
      size: metadata.length,
      totalSize: metadata.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
      Metadata: metadata,
    });
    return;
  }

  // Handle all / allLeaves / unwatched / recentlyViewed / genre/{k} / year/{k}
  const typeParam = ctx.url.searchParams.get('type');
  let includeItemTypes = sec.type === 'show' ? 'Series' : 'Movie';
  if (sub === 'allLeaves' || typeParam === '4') {
    includeItemTypes = 'Episode';
  } else if (typeParam === '3') {
    includeItemTypes = 'Season';
  } else if (typeParam === '1') {
    includeItemTypes = 'Movie';
  } else if (typeParam === '2') {
    includeItemTypes = 'Series';
  }

  const sort = mapSortParam(ctx.url.searchParams.get('sort') ?? undefined);
  let sortBy = sort.sortBy;
  let sortOrder = sort.sortOrder;
  let isPlayed: boolean | undefined;
  let filters: string | undefined;

  if (sub === 'unwatched' || ctx.url.searchParams.get('unwatched') === '1') {
    isPlayed = false;
  } else if (sub === 'recentlyViewed' || sub === 'recentlyViewedShows') {
    sortBy = 'DatePlayed,SortName';
    sortOrder = 'Descending';
    filters = 'IsPlayed';
  }

  const genres = sub === 'genre' && subKey ? decodeURIComponent(subKey) : ctx.url.searchParams.get('genre') ?? undefined;
  const years = sub === 'year' && subKey ? decodeURIComponent(subKey) : ctx.url.searchParams.get('year') ?? undefined;
  const nameStartsWith =
    sub === 'firstCharacter' && subKey
      ? decodeURIComponent(subKey)
      : ctx.url.searchParams.get('nameStartsWith') ?? undefined;
  const searchTerm = ctx.url.searchParams.get('title') ?? ctx.url.searchParams.get('query') ?? undefined;

  const limit = ctx.containerSize > 0 ? ctx.containerSize : undefined;
  const startIndex = ctx.containerStart > 0 ? ctx.containerStart : 0;

  const jfRes = await deps.jellyfin.getSectionItems(sec, {
    startIndex,
    limit,
    includeItemTypes,
    sortBy,
    sortOrder,
    genres,
    years,
    nameStartsWith,
    isPlayed,
    filters,
    searchTerm,
  });

  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const metadata = (jfRes.Items ?? []).map((item) =>
    mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }),
  );
  sendPlex(req, res, {
    size: metadata.length,
    totalSize: jfRes.TotalRecordCount ?? metadata.length,
    offset: startIndex,
    allowSync: false,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    librarySectionID: sec.sectionId,
    librarySectionTitle: sec.title,
    librarySectionUUID: sec.uuid,
    title1: sec.title,
    viewGroup: includeItemTypes === 'Series' ? 'show' : includeItemTypes === 'Episode' ? 'episode' : 'movie',
    Metadata: metadata,
  });
}

export async function handleGlobalLibraryRecentlyAdded(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const sections = await deps.jellyfin.refreshSections(false);
  const perSection = Math.max(5, Math.ceil((ctx.containerSize || 30) / Math.max(1, sections.length)));
  const lists = await Promise.all(
    sections.map(async (sec) => {
      if (isLiveSection(sec)) {
        const rooms = await deps.live.getCombinedRecommend(1, perSection).catch(() => []);
        return rooms.map((r) => mapLiveRoomToPlex(r, deps.store, sec));
      }
      if (isBiliSection(sec)) {
        const items = await deps.bilibili.getRecommendFeed(perSection).catch(() => []);
        return items.map((item) => mapBiliSummaryToPlex(item, deps.store, sec));
      }
      const items = await deps.jellyfin.getLatestItems(sec, perSection);
      return items.map((item) => mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
    }),
  );
  const merged = lists
    .flat()
    .sort((a, b) => Number(b.addedAt ?? 0) - Number(a.addedAt ?? 0))
    .slice(0, ctx.containerSize || 30);
  sendPlex(req, res, {
    size: merged.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Metadata: merged,
  });
}

export async function handleGlobalLibraryOnDeck(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const [resume, nextUp] = await Promise.all([
    deps.jellyfin.getResumeItems(undefined, 'Video', 20),
    deps.jellyfin.getNextUpItems(undefined, undefined, 20),
  ]);
  const seen = new Set<string>();
  const combined = [...resume, ...nextUp].filter((i) => {
    if (seen.has(i.Id)) return false;
    seen.add(i.Id);
    return true;
  });
  const metadata = await Promise.all(
    combined.map(async (item) => {
      const sec = await deps.jellyfin.findSectionForItem(item);
      return mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys });
    }),
  );
  sendPlex(req, res, {
    size: metadata.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Metadata: metadata,
  });
}

export async function handleSectionArtwork(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PlexDeps,
  sectionId: string,
  kind: 'thumb' | 'art',
): Promise<void> {
  await deps.jellyfin.refreshSections(false);
  const sec: VirtualSection | undefined = deps.store.getSectionById(sectionId);
  if (!sec) {
    sendHttpError(res, 404);
    return;
  }
  if (isLiveSection(sec)) {
    const sample = await deps.live.getCombinedRecommend(1, 1).catch(() => []);
    const cover = sample[0]?.cover;
    if (!cover) {
      sendHttpError(res, 404);
      return;
    }
    try {
      if (kind === 'thumb') {
        const rendered = await renderWidthFitPoster(cover, {});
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
      }
      const upstream = await fetch(cover);
      if (!upstream.ok) {
        sendHttpError(res, 404);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', upstream.headers.get('content-type') ?? 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=300');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
    } catch {
      sendHttpError(res, 502);
    }
    return;
  }
  if (isBiliSection(sec)) {
    const sample = await deps.bilibili.getRecommendFeed(1).catch(() => []);
    const pic = sample[0]?.pic;
    if (!pic) {
      sendHttpError(res, 404);
      return;
    }
    try {
      if (kind === 'thumb') {
        const rendered = await renderWidthFitPoster(pic, deps.bilibili.getMediaHeaders());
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
      }
      const upstream = await fetch(pic, { headers: deps.bilibili.getMediaHeaders() });
      if (!upstream.ok) {
        sendHttpError(res, 404);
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
      sendHttpError(res, 502);
    }
    return;
  }
  const sample = await deps.jellyfin.getSectionItems(sec, { limit: 1 });
  const first = sample.Items?.[0];
  if (!first) {
    sendHttpError(res, 404);
    return;
  }
  const imgType = kind === 'art' ? 'Backdrop' : 'Primary';
  const url = deps.jellyfin.buildUrl(`/Items/${first.Id}/Images/${imgType}`, { maxWidth: kind === 'art' ? 1280 : 600 }, true);
  try {
    const upstream = await fetch(url);
    if (!upstream.ok) {
      sendHttpError(res, 404);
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
    sendHttpError(res, 502);
  }
}
