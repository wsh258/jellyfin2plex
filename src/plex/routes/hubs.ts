import type { IncomingMessage, ServerResponse } from 'node:http';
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
      title: 'Continue Watching',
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
    const latest = await deps.jellyfin.getLatestItems(sec, 16);
    if (latest.length === 0) continue;
    const meta = latest.map((item) => mapJellyfinItemToPlex(item, deps.store, sec, { exposeEmbeddedSubtitleKeys }));
    hubs.push({
      key: `/library/sections/${sec.sectionId}/recentlyAdded`,
      title: `Recently Added - ${sec.title}`,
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
    title: 'Continue Watching',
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

  const hubs: PlexNode[] = [];
  const cw = await buildContinueWatchingItems(deps, sec.libraryId, 16, exposeEmbeddedSubtitleKeys);
  if (cw.length > 0) {
    hubs.push({
      key: `/library/sections/${sec.sectionId}/onDeck`,
      title: 'Continue Watching',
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
      title: 'Recently Added',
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
      title: 'Top Rated',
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
  const items = await deps.jellyfin.searchItems(query, 'Movie,Series,Episode', limit * 2).catch(() => []);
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
      title: 'Movies',
      type: 'movie',
      hubIdentifier: 'movie',
      size: movies.length,
      more: false,
      Metadata: movies,
    },
    {
      title: 'TV Shows',
      type: 'show',
      hubIdentifier: 'show',
      size: shows.length,
      more: false,
      Metadata: shows,
    },
    {
      title: 'Episodes',
      type: 'episode',
      hubIdentifier: 'episode',
      size: episodes.length,
      more: false,
      Metadata: episodes,
    },
  ];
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
  const items = await deps.jellyfin.searchItems(query, 'Movie,Series,Episode', limit).catch(() => []);
  const exposeEmbeddedSubtitleKeys = classifyClient(ctx.platform, ctx.product, ctx.device, ctx.profileName) !== 'native';
  const metadata = await Promise.all(
    items.map(async (item) => {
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
