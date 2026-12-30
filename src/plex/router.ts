import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBiliSection } from '../bilibili/ids.js';
import { isLiveSection } from '../live/ids.js';
import { createLogger } from '../logger.js';
import { answerFailure, BadRequestError, parseRequestUrl } from '../net/requestTarget.js';
import { authenticateRequest, buildPlexContext } from './auth.js';
import {
  handleContinueWatching,
  handleHubsHome,
  handleHubSearch,
  handleSectionHubs,
  handleSimpleSearch,
} from './routes/hubs.js';
import {
  handleGlobalLibraryOnDeck,
  handleGlobalLibraryRecentlyAdded,
  handleSectionArtwork,
  handleSectionDetail,
  handleSectionItems,
  handleSections,
} from './routes/library.js';
import {
  handleMetadata,
  handleMetadataAllLeaves,
  handleMetadataChildren,
  handleMetadataImage,
  handleMetadataRelated,
  handlePhotoTranscode,
} from './routes/metadata.js';
import {
  handleDecision,
  handleDirectPart,
  handleStartDASH,
  handleStartHLS,
  handleStreamSubtitle,
  handleTranscodePing,
  handleTranscodeSessionAsset,
  handleTranscodeStop,
  handleTranscodeSubtitles,
} from './routes/playback.js';
import {
  handlePlaylistsEmpty,
  handlePlayQueueCreate,
  handlePlayQueueGet,
  handlePlayQueueMutate,
} from './routes/playqueues.js';
import {
  handleAccounts,
  handleClientProfiles,
  handleDevices,
  handleEventSource,
  handleIdentity,
  handleMediaProviders,
  handleMyPlexAccount,
  handleMyPlexClaim,
  handlePrefs,
  handleRoot,
  handleServers,
  handleStatusSessions,
} from './routes/server.js';
import { handlePartSelect, handleScrobble, handleTimeline } from './routes/state.js';
import { sendEmptyOk, sendHttpError, sendPlex, setPlexCorsHeaders } from './serializer.js';
import type { PlexDeps } from './types.js';

const log = createLogger('plex-router');

export interface PlexRouterOptions {
  deps: PlexDeps;
  handleAdmin?: (req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<boolean>;
}

export function createPlexHandler(options: PlexRouterOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const { deps, handleAdmin } = options;

  return (req: IncomingMessage, res: ServerResponse) => {
    void dispatch(req, res, deps, handleAdmin).catch((err) => {
      if (err instanceof BadRequestError) {
        log.debug('Bad request', { method: req.method, err: err.message });
        answerFailure(res, 400);
        return;
      }
      log.error('Unhandled request error', {
        method: req.method,
        url: req.url,
        err: err instanceof Error ? err.message : String(err),
      });
      answerFailure(res, 500);
    });
  };
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PlexDeps,
  handleAdmin?: (req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<boolean>,
): Promise<void> {
  setPlexCorsHeaders(req, res);
  parseRequestUrl(req); // Malformed requests are refused before anything else, preflights included.

  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    res.setHeader('Content-Length', '0');
    res.end();
    return;
  }

  const ctx = buildPlexContext(req, deps.config, deps.store);
  const pathname = ctx.url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';

  log.debug('HTTP request', {
    method,
    pathname,
    client: ctx.product || ctx.platform || undefined,
    auth: ctx.authenticated,
  });

  // Optional embedded admin panel route (/jellyfin2plex)
  if (handleAdmin && (pathname === '/jellyfin2plex' || pathname.startsWith('/jellyfin2plex/'))) {
    const handled = await handleAdmin(req, res, pathname);
    if (handled) return;
  }

  // Public endpoints (no auth required)
  if (pathname === '/identity') {
    handleIdentity(req, res, deps);
    return;
  }

  // Allow active transcode session segments even if a native player omits X-Plex-Token on segment fetches.
  // The session component is a random token made here, checked by handleTranscodeSessionAsset.
  const isTranscodeSegment =
    (method === 'GET' || method === 'HEAD') &&
    /^\/(?:video|music|audio)\/:\/transcode\/universal\/session\/[^/]+\/.+$/.test(pathname);
  if (!isTranscodeSegment) {
    const ok = await authenticateRequest(ctx, deps);
    if (!ok) {
      log.warn('Unauthorized Plex request', {
        method,
        pathname,
        client: ctx.product || ctx.platform || undefined,
        hasToken: Boolean(ctx.token),
        ip: req.socket.remoteAddress,
      });
      res.statusCode = 401;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<html><head><title>Unauthorized</title></head><body><h1>401 Unauthorized</h1></body></html>');
      return;
    }
  }

  // Root & Server info
  if (pathname === '/') {
    handleRoot(req, res, deps);
    return;
  }
  if (pathname === '/media/providers') {
    await handleMediaProviders(req, res, ctx, deps);
    return;
  }
  if (pathname === '/servers') {
    handleServers(req, res, deps);
    return;
  }
  if (pathname === '/myplex/account') {
    handleMyPlexAccount(req, res, deps);
    return;
  }
  if (pathname === '/myplex/claim' && method === 'POST') {
    await handleMyPlexClaim(req, res, ctx, deps);
    return;
  }
  if (pathname === '/:/prefs') {
    if (method === 'PUT') {
      sendEmptyOk(req, res);
    } else {
      handlePrefs(req, res, deps);
    }
    return;
  }
  if (pathname === '/myplex/refreshReachability') {
    sendEmptyOk(req, res);
    return;
  }
  if (pathname === '/clients/profiles') {
    handleClientProfiles(req, res);
    return;
  }
  if (/^\/accounts(?:\/\d+)?$/.test(pathname)) {
    handleAccounts(req, res, deps);
    return;
  }
  if (/^\/devices(?:\/[^/]+)?$/.test(pathname)) {
    handleDevices(req, res, deps);
    return;
  }
  if (pathname === '/activities' || pathname === '/butler' || pathname === '/updater/status') {
    sendPlex(req, res, { size: 0 });
    return;
  }
  if (pathname === '/status/sessions') {
    handleStatusSessions(req, res, deps);
    return;
  }
  if (pathname === '/status/sessions/history/all') {
    sendPlex(req, res, { size: 0 });
    return;
  }
  if (pathname === '/:/eventsource/notifications') {
    handleEventSource(req, res);
    return;
  }
  if (pathname === '/:/websockets/notifications') {
    sendHttpError(res, 404);
    return;
  }
  if (pathname === '/sync') {
    sendPlex(req, res, { size: 0, content: 'plugins' });
    return;
  }
  if (pathname === '/clients') {
    sendPlex(req, res, { size: 0 });
    return;
  }

  // Library sections
  if (pathname === '/library/sections') {
    await handleSections(req, res, ctx, deps);
    return;
  }
  let m = pathname.match(/^\/library\/sections\/(\d+)$/);
  if (m) {
    await handleSectionDetail(req, res, ctx, deps, m[1]);
    return;
  }
  m = pathname.match(/^\/library\/sections\/(\d+)\/(thumb|art|composite)(?:\/\d+)?$/i);
  if (m) {
    const kind = m[2].toLowerCase() === 'art' ? 'art' : 'thumb';
    await handleSectionArtwork(req, res, deps, m[1], kind);
    return;
  }
  m = pathname.match(/^\/library\/sections\/(\d+)\/refresh$/);
  if (m) {
    deps.jellyfin.invalidateCache();
    await deps.jellyfin.refreshSections(true);
    sendEmptyOk(req, res);
    return;
  }
  m = pathname.match(/^\/library\/sections\/(\d+)\/([^/]+)(?:\/([^/]+))?$/);
  if (m) {
    await handleSectionItems(req, res, ctx, deps, m[1], m[2], m[3]);
    return;
  }
  // PS5 Plex App fetches category Directory.key directly at root (e.g. GET /bili_rcmd_fresh, GET /live_douyu)
  m = pathname.match(/^\/(bili_[a-z0-9_]+)$/);
  if (m) {
    const biliSec = deps.store.getSections().find((s) => isBiliSection(s));
    if (biliSec) {
      await handleSectionItems(req, res, ctx, deps, String(biliSec.sectionId), 'genre', m[1]);
      return;
    }
  }
  m = pathname.match(/^\/(live_[a-z0-9_]+)$/);
  if (m) {
    const liveSec = deps.store.getSections().find((s) => isLiveSection(s));
    if (liveSec) {
      await handleSectionItems(req, res, ctx, deps, String(liveSec.sectionId), 'genre', m[1]);
      return;
    }
  }

  if (pathname === '/library/recentlyAdded') {
    await handleGlobalLibraryRecentlyAdded(req, res, ctx, deps);
    return;
  }
  if (pathname === '/library/onDeck') {
    await handleGlobalLibraryOnDeck(req, res, ctx, deps);
    return;
  }
  if (pathname === '/library/collections' || pathname === '/library/all') {
    await handleGlobalLibraryRecentlyAdded(req, res, ctx, deps);
    return;
  }
  if (pathname === '/library/search') {
    await handleSimpleSearch(req, res, ctx, deps);
    return;
  }

  // Metadata
  m = pathname.match(/^\/library\/metadata\/([^/]+)\/children$/);
  if (m) {
    await handleMetadataChildren(req, res, ctx, deps, m[1]);
    return;
  }
  m = pathname.match(/^\/library\/metadata\/([^/]+)\/allLeaves$/);
  if (m) {
    await handleMetadataAllLeaves(req, res, ctx, deps, m[1]);
    return;
  }
  m = pathname.match(/^\/library\/metadata\/([^/]+)\/(?:related|extras|extras\/all)$/);
  if (m) {
    await handleMetadataRelated(req, res, ctx, deps, m[1]);
    return;
  }
  m = pathname.match(/^\/library\/metadata\/([^/]+)\/(thumb|art|poster|banner|clearLogo|logo|background|composite|squareArt)(?:\/[^/]+)?$/i);
  if (m) {
    await handleMetadataImage(req, res, deps, m[1], m[2]);
    return;
  }
  m = pathname.match(/^\/library\/metadata\/([^/]+)\/userState$/);
  if (m) {
    sendPlex(req, res, { size: 0 });
    return;
  }
  m = pathname.match(/^\/library\/metadata\/([^/]+)$/);
  if (m) {
    await handleMetadata(req, res, ctx, deps, m[1]);
    return;
  }

  if (pathname === '/photo/:/transcode') {
    await handlePhotoTranscode(req, res, ctx, deps);
    return;
  }

  // Hubs & Search
  if (pathname === '/hubs' || pathname === '/hubs/promoted' || pathname === '/hubs/home/recentlyAdded') {
    await handleHubsHome(req, res, ctx, deps);
    return;
  }
  if (pathname === '/hubs/continueWatching' || pathname === '/hubs/home/onDeck') {
    await handleContinueWatching(req, res, ctx, deps, undefined, false);
    return;
  }
  if (pathname === '/hubs/continueWatching/items' || pathname === '/hubs/home/continueWatching') {
    await handleContinueWatching(req, res, ctx, deps, undefined, true);
    return;
  }
  m = pathname.match(/^\/hubs\/sections\/(\d+)\/continueWatching\/items$/);
  if (m) {
    await handleContinueWatching(req, res, ctx, deps, m[1], true);
    return;
  }
  m = pathname.match(/^\/hubs\/sections\/(\d+)(?:\/promoted)?$/);
  if (m) {
    await handleSectionHubs(req, res, ctx, deps, m[1]);
    return;
  }
  if (pathname === '/hubs/search' || pathname === '/hubs/search/voice') {
    await handleHubSearch(req, res, ctx, deps);
    return;
  }
  if (pathname === '/search') {
    await handleSimpleSearch(req, res, ctx, deps);
    return;
  }
  m = pathname.match(/^\/hubs\/metadata\/([^/]+)(?:\/(?:related|postplay))?$/);
  if (m) {
    await handleMetadataRelated(req, res, ctx, deps, m[1]);
    return;
  }

  // PlayQueues & Playlists
  if (pathname === '/playQueues') {
    if (method === 'POST') {
      await handlePlayQueueCreate(req, res, ctx, deps);
    } else {
      sendPlex(req, res, { size: 0 });
    }
    return;
  }
  m = pathname.match(/^\/playQueues\/(\d+)(?:\/(shuffle|unshuffle|reset|items))?$/);
  if (m) {
    if (method === 'GET' && !m[2]) {
      await handlePlayQueueGet(req, res, ctx, deps, m[1]);
    } else {
      await handlePlayQueueMutate(req, res, ctx, deps, m[1], m[2] ?? 'update');
    }
    return;
  }
  if (pathname === '/playlists' || pathname === '/playlists/all') {
    handlePlaylistsEmpty(req, res);
    return;
  }

  // Watch state & track preferences
  if (pathname === '/:/timeline' || pathname === '/:/progress') {
    await handleTimeline(req, res, ctx, deps);
    return;
  }
  if (pathname === '/:/scrobble') {
    await handleScrobble(req, res, ctx, deps, true);
    return;
  }
  if (pathname === '/:/unscrobble') {
    await handleScrobble(req, res, ctx, deps, false);
    return;
  }
  if (pathname === '/:/rate' || pathname === '/actions/removeFromContinueWatching') {
    sendEmptyOk(req, res);
    return;
  }

  // Playback & transcode
  if (/^\/(?:video|music|audio)\/:\/transcode\/universal\/decision$/.test(pathname)) {
    await handleDecision(req, res, ctx, deps);
    return;
  }
  if (/^\/(?:video|music|audio)\/:\/transcode\/universal\/start\.m3u8$/.test(pathname)) {
    await handleStartHLS(req, res, ctx, deps);
    return;
  }
  if (/^\/(?:video|music|audio)\/:\/transcode\/universal\/start\.mpd$/.test(pathname)) {
    await handleStartDASH(req, res, ctx, deps);
    return;
  }
  m = pathname.match(/^\/(?:video|music|audio)\/:\/transcode\/universal\/session\/([^/]+)\/(.+)$/);
  if (m) {
    await handleTranscodeSessionAsset(req, res, ctx, deps, m[1], m[2]);
    return;
  }
  if (/^\/(?:video|music|audio)\/:\/transcode\/universal\/ping$/.test(pathname)) {
    handleTranscodePing(req, res, ctx, deps);
    return;
  }
  if (/^\/(?:video|music|audio)\/:\/transcode\/universal\/stop$/.test(pathname)) {
    await handleTranscodeStop(req, res, ctx, deps);
    return;
  }
  if (/^\/(?:video|music|audio|subtitles)\/:\/transcode\/universal\/(?:subtitles|start)$/.test(pathname)) {
    await handleTranscodeSubtitles(req, res, ctx, deps);
    return;
  }

  // Direct parts & streams
  m = pathname.match(/^\/library\/parts\/(\d+)(?:\/\d+(?:\/[^/]*)?|\/[^/]*)?$/);
  if (m) {
    if (method === 'PUT' || method === 'POST') {
      handlePartSelect(req, res, ctx, deps, m[1]);
    } else {
      await handleDirectPart(req, res, ctx, deps, m[1]);
    }
    return;
  }
  m = pathname.match(/^\/library\/streams\/(\d+)$/);
  if (m) {
    await handleStreamSubtitle(req, res, ctx, deps, m[1]);
    return;
  }

  // Fallback for minor endpoints official Plex clients probe
  if (
    pathname.startsWith('/diagnostics') ||
    pathname.startsWith('/transcode/sessions') ||
    pathname.startsWith('/statistics') ||
    pathname.startsWith('/system') ||
    pathname.startsWith('/service/')
  ) {
    sendPlex(req, res, { size: 0 });
    return;
  }

  log.warn('Unhandled Plex endpoint', {
    method,
    pathname,
    client: ctx.product || ctx.platform || undefined,
  });
  sendHttpError(res, 404, 'Not Found');
}
