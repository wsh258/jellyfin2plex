import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBiliSection } from '../../bilibili/ids.js';
import { mapBiliSummaryToPlex } from '../../bilibili/mapper.js';
import { isLiveSection } from '../../live/ids.js';
import { mapLiveRoomToPlex } from '../../live/mapper.js';
import type { PlexRequestContext } from '../auth.js';
import { mapJellyfinItemToPlex } from '../mapper.js';
import { classifyClient } from '../playback/decision.js';
import { sendPlex, type PlexNode } from '../serializer.js';
import { PLEX_LIBRARY_IDENTIFIER, type PlexDeps } from '../types.js';

async function buildContinueWatchingItems(
  deps: PlexDeps,
  parentId?: string,
  limit = 20,
  exposeEmbeddedSubtitleKeys = false,
): Promise<PlexNode[]> {
  const [resume, nextUp] = await Promise.all([
    deps.jellyfin.getResumeItems(parentId, 'Video', limit),
    deps.jellyfin.getNextUpItems(parentId, undefined, limit),
  ]);
  const seen = new Set<string>();
  const combined = [...resume, ...nextUp].filter((i) => {
    if (seen.has(i.Id)) return false;
    seen.add(i.Id);
    return true;
  }).slice(0, limit);

  return Promise.all(
    combined.map(async (item) => {
      const sec = await deps.jellyfin.findSectionForItem(item);
      return mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys });
    }),
  );
}

export async function handleHubsHome(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const sections = await deps.jellyfin.refreshSections(false);
  const hubs: PlexNode[] = [];

  const cw = await buildContinueWatchingItems(deps, undefined, 20, exposeEmbeddedSubtitleKeys);
  if (cw.length > 0) {
    hubs.push({
      hubKey: '/hubs/continueWatching',
      key: '/hubs/home/continueWatching',
      title: '继续观看',
      type: 'mixed',
      hubIdentifier: 'home.continue',
      context: 'hub.home.continue',
      size: cw.length,
      more: false,
      style: 'hero',
      promoted: true,
      Metadata: cw,
    });
  }

  for (const sec of sections) {
    if (isLiveSection(sec)) {
      const favs = await deps.live.getLiveFavorites(false).catch(() => []);
      const rooms = favs.length > 0 ? favs : await deps.live.getCombinedRecommend(1, 16).catch(() => []);
      if (rooms.length === 0) continue;
      const meta = rooms.slice(0, 16).map((r) => mapLiveRoomToPlex(r, deps.store, sec));
      hubs.push({
        key: `/library/sections/${sec.sectionId}/all?genre=${favs.length > 0 ? 'live_favorites' : 'live_all'}`,
        title: `${sec.title} - ${favs.length > 0 ? '我的关注' : '热门'}`,
        type: 'movie',
        hubIdentifier: `home.live.${sec.sectionId}`,
        context: 'hub.home.recentlyadded',
        size: meta.length,
        more: true,
        promoted: true,
        Metadata: meta,
      });
      continue;
    }
    if (isBiliSection(sec)) {
      const biliItems = await deps.bilibili.getRecommendFeed(16).catch(() => []);
      if (biliItems.length === 0) continue;
      const meta = biliItems.map((item) => mapBiliSummaryToPlex(item, deps.store, sec));
      hubs.push({
        key: `/library/sections/${sec.sectionId}/all?genre=rcmd`,
        title: `${sec.title} - 推荐`,
        type: 'movie',
        hubIdentifier: `home.bilibili.${sec.sectionId}`,
        context: 'hub.home.recentlyadded',
        size: meta.length,
        more: true,
        promoted: true,
        Metadata: meta,
      });
      continue;
    }
    const latest = await deps.jellyfin.getLatestItems(sec, 16);
    if (latest.length === 0) continue;
    const meta = latest.map((item) => mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
    hubs.push({
      key: `/library/sections/${sec.sectionId}/recentlyAdded`,
      title: `最近添加 - ${sec.title}`,
      type: sec.type === 'show' ? 'episode' : 'movie',
      hubIdentifier: `home.recentlyadded.${sec.sectionId}`,
      context: `hub.home.recentlyadded`,
      size: meta.length,
      more: meta.length >= 16,
      promoted: true,
      Metadata: meta,
    });
  }

  sendPlex(req, res, {
    size: hubs.length,
    allowSync: false,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Hub: hubs,
  });
}

export async function handleContinueWatching(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  sectionId?: string,
  itemsOnly = false,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  let parentId: string | undefined;
  if (sectionId) {
    await deps.jellyfin.refreshSections(false);
    const sec = deps.store.getSectionById(sectionId);
    if (isLiveSection(sec)) {
      const favs = await deps.live.getLiveFavorites(false).catch(() => []);
      const cw = favs.map((r) => mapLiveRoomToPlex(r, deps.store, sec));
      if (itemsOnly) {
        sendPlex(req, res, { size: cw.length, identifier: PLEX_LIBRARY_IDENTIFIER, Metadata: cw });
        return;
      }
      sendPlex(req, res, {
        size: cw.length > 0 ? 1 : 0,
        identifier: PLEX_LIBRARY_IDENTIFIER,
        Hub:
          cw.length > 0
            ? [
                {
                  hubKey: `/library/sections/${sec!.sectionId}/onDeck`,
                  key: `/library/sections/${sec!.sectionId}/onDeck`,
                  title: '我的关注',
                  type: 'movie',
                  hubIdentifier: 'home.continue',
                  context: 'hub.home.continue',
                  size: cw.length,
                  more: false,
                  promoted: true,
                  Metadata: cw,
                },
              ]
            : [],
      });
      return;
    }
    if (isBiliSection(sec)) {
      const hist = deps.bilibili.isLoggedIn() ? await deps.bilibili.getHistoryFeed(20).catch(() => []) : [];
      const cw = hist.map((item) => mapBiliSummaryToPlex(item, deps.store, sec));
      if (itemsOnly) {
        sendPlex(req, res, { size: cw.length, identifier: PLEX_LIBRARY_IDENTIFIER, Metadata: cw });
        return;
      }
      sendPlex(req, res, {
        size: cw.length > 0 ? 1 : 0,
        identifier: PLEX_LIBRARY_IDENTIFIER,
        Hub:
          cw.length > 0
            ? [
                {
                  hubKey: `/library/sections/${sec!.sectionId}/onDeck`,
                  key: `/library/sections/${sec!.sectionId}/onDeck`,
                  title: '观看历史',
                  type: 'movie',
                  hubIdentifier: 'home.continue',
                  context: 'hub.home.continue',
                  size: cw.length,
                  more: false,
                  promoted: true,
                  Metadata: cw,
                },
              ]
            : [],
      });
      return;
    }
    parentId = sec?.libraryId;
  }
  const cw = await buildContinueWatchingItems(deps, parentId, 20, exposeEmbeddedSubtitleKeys);
  if (itemsOnly) {
    sendPlex(req, res, {
      size: cw.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      Metadata: cw,
    });
    return;
  }
  const hub: PlexNode = {
    hubKey: '/hubs/continueWatching',
    key: '/hubs/continueWatching/items',
    title: '继续观看',
    type: 'mixed',
    hubIdentifier: 'home.continue',
    context: 'hub.home.continue',
    size: cw.length,
    more: false,
    style: 'hero',
    promoted: true,
    Metadata: cw,
  };
  sendPlex(req, res, {
    size: cw.length > 0 ? 1 : 0,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Hub: cw.length > 0 ? [hub] : [],
  });
}

export async function handleSectionHubs(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  sectionId: string,
): Promise<void> {
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  await deps.jellyfin.refreshSections(false);
  const sec = deps.store.getSectionById(sectionId);
  if (!sec) {
    sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER });
    return;
  }

  if (isLiveSection(sec)) {
    const hasFavs = deps.live.getFavorites().length > 0;
    const [favRes, dyRes, hyRes, dyinRes] = await Promise.allSettled([
      hasFavs ? deps.live.getLiveFavorites(true) : Promise.resolve([]),
      deps.live.getRecommend('douyu', 1, 20),
      deps.live.getRecommend('huya', 1, 20),
      deps.live.getRecommend('douyin', 1, 15),
    ]);
    const liveHubs: PlexNode[] = [];
    const pushLiveHub = (
      resSettled: PromiseSettledResult<Awaited<ReturnType<typeof deps.live.getRecommend>>>,
      genre: string,
      title: string,
      hubId: string,
      promoted: boolean,
    ) => {
      if (resSettled.status !== 'fulfilled' || resSettled.value.length === 0) return;
      const meta = resSettled.value.map((r) => mapLiveRoomToPlex(r, deps.store, sec));
      liveHubs.push({
        key: `/library/sections/${sec.sectionId}/all?genre=${genre}`,
        title,
        type: 'movie',
        hubIdentifier: `${hubId}.${sec.sectionId}`,
        context: promoted ? 'hub.recentlyadded' : 'hub.toprated',
        size: meta.length,
        more: true,
        promoted,
        Metadata: meta,
      });
    };
    pushLiveHub(favRes, 'live_favorites', '我的关注（正在直播）', 'live.favorites', true);
    pushLiveHub(dyRes, 'live_douyu', '斗鱼热门', 'live.douyu', true);
    pushLiveHub(hyRes, 'live_huya', '虎牙热门', 'live.huya', true);
    pushLiveHub(dyinRes, 'live_douyin', '抖音热门', 'live.douyin', true);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    sendPlex(req, res, {
      size: liveHubs.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
      Hub: liveHubs,
    });
    return;
  }

  if (isBiliSection(sec)) {
    const loggedIn = deps.bilibili.isLoggedIn();
    const [rcmdRes, dynRes, popRes, favRes, toViewRes, histRes] = await Promise.allSettled([
      deps.bilibili.getRecommendFeed(20, { force: true }),
      loggedIn ? deps.bilibili.getDynamicFeed(20, { force: true }) : Promise.resolve([]),
      deps.bilibili.getPopularFeed(1, 20),
      loggedIn ? deps.bilibili.getFavoriteFeed(1, 20, { force: true }).then((r) => r.items) : Promise.resolve([]),
      loggedIn ? deps.bilibili.getToViewFeed(20, { force: true }) : Promise.resolve([]),
      loggedIn ? deps.bilibili.getHistoryFeed(20, { force: true }) : Promise.resolve([]),
    ]);

    const biliHubs: PlexNode[] = [];
    const pushHub = (
      resSettled: PromiseSettledResult<Awaited<ReturnType<typeof deps.bilibili.getRecommendFeed>>>,
      genre: string,
      title: string,
      hubId: string,
      promoted: boolean,
    ) => {
      if (resSettled.status !== 'fulfilled' || resSettled.value.length === 0) return;
      const meta = resSettled.value.map((item) => mapBiliSummaryToPlex(item, deps.store, sec));
      biliHubs.push({
        key: `/library/sections/${sec.sectionId}/all?genre=${genre}`,
        title,
        type: 'movie',
        hubIdentifier: `${hubId}.${sec.sectionId}`,
        context: promoted ? 'hub.recentlyadded' : 'hub.toprated',
        size: meta.length,
        more: true,
        promoted,
        Metadata: meta,
      });
    };

    pushHub(rcmdRes, 'rcmd_fresh', '首页推荐', 'bili.recommend', true);
    pushHub(dynRes, 'dynamic_fresh', '关注动态', 'bili.dynamic', true);
    pushHub(popRes, 'popular', '综合热门', 'bili.popular', true);
    pushHub(favRes, 'bili_fav', '我的收藏夹', 'bili.favorites', true);
    pushHub(toViewRes, 'bili_toview', '稍后再看', 'bili.toview', false);
    pushHub(histRes, 'history', '观看历史', 'bili.history', false);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    sendPlex(req, res, {
      size: biliHubs.length,
      identifier: PLEX_LIBRARY_IDENTIFIER,
      librarySectionID: sec.sectionId,
      librarySectionTitle: sec.title,
      librarySectionUUID: sec.uuid,
      Hub: biliHubs,
    });
    return;
  }

  const hubs: PlexNode[] = [];
  const cw = await buildContinueWatchingItems(deps, sec.libraryId, 16, exposeEmbeddedSubtitleKeys);
  if (cw.length > 0) {
    hubs.push({
      key: `/library/sections/${sec.sectionId}/onDeck`,
      title: '继续观看',
      type: sec.type === 'show' ? 'episode' : 'movie',
      hubIdentifier: `${sec.type}.inprogress.${sec.sectionId}`,
      context: 'hub.inprogress',
      size: cw.length,
      more: false,
      promoted: true,
      Metadata: cw,
    });
  }

  const latest = await deps.jellyfin.getLatestItems(sec, 20);
  if (latest.length > 0) {
    const meta = latest.map((item) => mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
    hubs.push({
      key: `/library/sections/${sec.sectionId}/recentlyAdded`,
      title: '最近添加',
      type: sec.type === 'show' ? 'episode' : 'movie',
      hubIdentifier: `${sec.type}.recentlyadded.${sec.sectionId}`,
      context: 'hub.recentlyadded',
      size: meta.length,
      more: meta.length >= 20,
      promoted: true,
      Metadata: meta,
    });
  }

  const top = await deps.jellyfin.getSectionItems(sec, {
    limit: 16,
    sortBy: 'CommunityRating,SortName',
    sortOrder: 'Descending',
  });
  if ((top.Items ?? []).length > 0) {
    const meta = (top.Items ?? []).map((item) =>
      mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }),
    );
    hubs.push({
      key: `/library/sections/${sec.sectionId}/all?sort=audienceRating:desc`,
      title: '高分推荐',
      type: sec.type,
      hubIdentifier: `${sec.type}.toprated.${sec.sectionId}`,
      context: 'hub.toprated',
      size: meta.length,
      more: meta.length >= 16,
      Metadata: meta,
    });
  }

  sendPlex(req, res, {
    size: hubs.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    librarySectionID: sec.sectionId,
    librarySectionTitle: sec.title,
    librarySectionUUID: sec.uuid,
    Hub: hubs,
  });
}

export async function handleHubSearch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const query = (ctx.url.searchParams.get('query') ?? '').trim();
  const limit = Number.parseInt(ctx.url.searchParams.get('limit') ?? '20', 10) || 20;

  if (!query) {
    sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER, Hub: [] });
    return;
  }

  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const biliActive = deps.bilibili.isActive();
  const liveActive = deps.live.isActive();
  const biliSec = biliActive ? deps.store.getSections().find((s) => isBiliSection(s)) : undefined;
  const liveSec = liveActive ? deps.store.getSections().find((s) => isLiveSection(s)) : undefined;
  const [items, biliResults, liveResults] = await Promise.all([
    deps.jellyfin.searchItems(query, 'Movie,Series,Episode', limit * 2).catch(() => []),
    biliActive ? deps.bilibili.searchVideos(query, limit).catch(() => []) : Promise.resolve([]),
    liveActive ? deps.live.searchAll(query, limit).catch(() => []) : Promise.resolve([]),
  ]);
  const movies: PlexNode[] = [];
  const shows: PlexNode[] = [];
  const episodes: PlexNode[] = [];

  for (const item of items) {
    const sec = await deps.jellyfin.findSectionForItem(item);
    const node = mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys });
    if (item.Type === 'Movie' && movies.length < limit) movies.push(node);
    else if (item.Type === 'Series' && shows.length < limit) shows.push(node);
    else if (item.Type === 'Episode' && episodes.length < limit) episodes.push(node);
  }

  const hubs: PlexNode[] = [
    {
      title: '电影',
      type: 'movie',
      hubIdentifier: 'movie',
      size: movies.length,
      more: false,
      Metadata: movies,
    },
    {
      title: '剧集',
      type: 'show',
      hubIdentifier: 'show',
      size: shows.length,
      more: false,
      Metadata: shows,
    },
    {
      title: '单集',
      type: 'episode',
      hubIdentifier: 'episode',
      size: episodes.length,
      more: false,
      Metadata: episodes,
    },
  ];
  if (biliActive && biliResults.length > 0) {
    const biliNodes = biliResults.map((v) => mapBiliSummaryToPlex(v, deps.store, biliSec));
    hubs.push({
      title: '哔哩哔哩',
      type: 'movie',
      hubIdentifier: 'bilibili.video',
      size: biliNodes.length,
      more: false,
      Metadata: biliNodes,
    });
  }
  if (liveActive && liveResults.length > 0) {
    const liveNodes = liveResults.map((r) => mapLiveRoomToPlex(r, deps.store, liveSec));
    hubs.push({
      title: '聚合直播',
      type: 'movie',
      hubIdentifier: 'live.room',
      size: liveNodes.length,
      more: false,
      Metadata: liveNodes,
    });
  }

  sendPlex(req, res, {
    size: hubs.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Hub: hubs,
  });
}

export async function handleSimpleSearch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const query = (ctx.url.searchParams.get('query') ?? '').trim();
  const limit = Number.parseInt(ctx.url.searchParams.get('limit') ?? '20', 10) || 20;
  if (!query) {
    sendPlex(req, res, { size: 0, identifier: PLEX_LIBRARY_IDENTIFIER, Metadata: [] });
    return;
  }
  const biliActive = deps.bilibili.isActive();
  const liveActive = deps.live.isActive();
  const biliSec = biliActive ? deps.store.getSections().find((s) => isBiliSection(s)) : undefined;
  const liveSec = liveActive ? deps.store.getSections().find((s) => isLiveSection(s)) : undefined;
  const [items, biliResults, liveResults] = await Promise.all([
    deps.jellyfin.searchItems(query, 'Movie,Series,Episode', limit).catch(() => []),
    biliActive ? deps.bilibili.searchVideos(query, limit).catch(() => []) : Promise.resolve([]),
    liveActive ? deps.live.searchAll(query, limit).catch(() => []) : Promise.resolve([]),
  ]);
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const jfMetadata = await Promise.all(
    items.map(async (item) => {
      const sec = await deps.jellyfin.findSectionForItem(item);
      return mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys });
    }),
  );
  const metadata = [
    ...jfMetadata,
    ...biliResults.map((v) => mapBiliSummaryToPlex(v, deps.store, biliSec)),
    ...liveResults.map((r) => mapLiveRoomToPlex(r, deps.store, liveSec)),
  ];
  sendPlex(req, res, {
    size: metadata.length,
    identifier: PLEX_LIBRARY_IDENTIFIER,
    Metadata: metadata,
  });
}
