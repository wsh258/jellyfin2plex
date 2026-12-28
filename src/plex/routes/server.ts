import type { IncomingMessage, ServerResponse } from 'node:http';
import type { VirtualSection } from '../../store.js';
import { hasUnforgeableHost, isSameOrigin } from '../../net/origin.js';
import { canSeeSession, isGrantStillValid, isOwnerToken, type PlexRequestContext } from '../auth.js';
import { redactText } from '../../logger.js';
import { sendHttpError, sendPlex, type MediaContainer, type PlexNode } from '../serializer.js';
import {
  CLIENT_PROFILE_NAMES,
  PLEX_LIBRARY_IDENTIFIER,
  TRANSCODER_VIDEO_BITRATES,
  TRANSCODER_VIDEO_QUALITIES,
  TRANSCODER_VIDEO_RESOLUTIONS,
  type PlexDeps,
} from '../types.js';
import { PlexTvDisabledError } from '../../plextv/client.js';

const ROOT_DIRECTORIES = [
  'actions',
  'activities',
  'butler',
  'channels',
  'clients',
  'devices',
  'diagnostics',
  'hubs',
  'library',
  'livetv',
  'media',
  'neighborhood',
  'playQueues',
  'playlists',
  'resources',
  'search',
  'server',
  'servers',
  'statistics',
  'system',
  'transcode',
  'updater',
  'user',
];

/** The playback sessions this request may be told about. */
function visibleSessions(ctx: PlexRequestContext, deps: PlexDeps) {
  return Array.from(deps.activeSessions.values()).filter((s) => canSeeSession(s.owner, ctx, deps));
}

function buildServerAttrs(ctx: PlexRequestContext, deps: PlexDeps, isProviders: boolean): Record<string, unknown> {
  const st = deps.store.getState();
  const claimed = Boolean(st.claimed && st.plexToken);
  const nowSec = Math.floor(Date.now() / 1000);
  const attrs: Record<string, unknown> = {
    allowCameraUpload: false,
    allowChannelAccess: false,
    allowMediaDeletion: false,
    allowSharing: false,
    allowSync: false,
    allowTuners: false,
    apiVersion: deps.config.apiVersion,
    backgroundProcessing: false,
    certificate: Boolean(st.certHash),
    companionProxy: false,
    countryCode: 'chn',
    diagnostics: '',
    eventStream: true,
    friendlyName: deps.config.plexServerName,
    livetv: 0,
    machineIdentifier: st.machineIdentifier,
    musicAnalysis: 0,
    myPlex: claimed,
    myPlexMappingState: claimed ? 'mapped' : 'unknown',
    myPlexSigninState: claimed ? 'ok' : 'none',
    myPlexSubscription: false,
    myPlexUsername: st.ownerUsername ?? '',
    ownerFeatures: '',
    platform: 'Linux',
    platformVersion: process.arch,
    pluginHost: false,
    pushNotifications: false,
    readOnlyLibraries: true,
    streamingBrainABRVersion: 3,
    streamingBrainVersion: 2,
    sync: false,
    transcoderActiveVideoSessions: visibleSessions(ctx, deps).filter((s) => s.mode !== 'directplay').length,
    transcoderAudio: true,
    transcoderLyrics: false,
    transcoderSubtitles: true,
    transcoderVideo: true,
    transcoderVideoBitrates: TRANSCODER_VIDEO_BITRATES,
    transcoderVideoQualities: TRANSCODER_VIDEO_QUALITIES,
    transcoderVideoResolutions: TRANSCODER_VIDEO_RESOLUTIONS,
    updatedAt: nowSec,
    updater: false,
    version: deps.config.serverVersion,
    voiceSearch: false,
  };
  if (!isProviders) {
    attrs.hubSearch = true;
    attrs.itemClusters = false;
    attrs.mediaProviders = true;
    attrs.multiuser = false;
    attrs.transcoderPhoto = true;
  }
  return attrs;
}

function sectionPivots(sec: VirtualSection): PlexNode[] {
  const id = String(sec.sectionId);
  const typeNum = sec.type === 'show' ? '2' : '1';
  return [
    {
      id: 'recommended',
      key: `/hubs/sections/${id}`,
      type: 'hub',
      title: 'Recommended',
      context: 'content.discover',
      symbol: 'star',
    },
    {
      id: 'library',
      key: `/library/sections/${id}/all?type=${typeNum}`,
      type: 'list',
      title: 'Library',
      context: 'content.library',
      symbol: 'library',
    },
    {
      id: 'categories',
      key: `/library/sections/${id}/categories`,
      type: 'list',
      title: 'Categories',
      context: 'content.categories',
      symbol: 'stack',
    },
  ];
}

export function handleIdentity(req: IncomingMessage, res: ServerResponse, deps: PlexDeps): void {
  const st = deps.store.getState();
  const mc: MediaContainer = {
    size: 0,
    apiVersion: deps.config.apiVersion,
    claimed: Boolean(st.claimed && st.plexToken),
    machineIdentifier: st.machineIdentifier,
    version: deps.config.serverVersion,
  };
  sendPlex(req, res, mc);
}

export function handleRoot(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): void {
  const mc: MediaContainer = {
    size: ROOT_DIRECTORIES.length,
    ...buildServerAttrs(ctx, deps, false),
    Directory: ROOT_DIRECTORIES.map((key) => ({ count: 1, key, title: key })),
  };
  sendPlex(req, res, mc);
}

export async function handleMediaProviders(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  const sections = await deps.jellyfin.refreshSections(false);
  const nowSec = Math.floor(Date.now() / 1000);

  const dirs: PlexNode[] = [{ hubKey: '/hubs', title: 'Home' }];
  for (const sec of sections) {
    const isShow = sec.type === 'show';
    const id = String(sec.sectionId);
    dirs.push({
      agent: isShow ? 'tv.plex.agents.series' : 'tv.plex.agents.movie',
      language: 'en-US',
      refreshing: false,
      scanner: isShow ? 'Plex TV Series' : 'Plex Movie',
      uuid: sec.uuid,
      id,
      key: `/library/sections/${id}`,
      hubKey: `/hubs/sections/${id}`,
      type: sec.type,
      title: sec.title,
      updatedAt: nowSec,
      scannedAt: nowSec,
      Pivot: sectionPivots(sec),
    });
  }

  const mc: MediaContainer = {
    size: 1,
    ...buildServerAttrs(ctx, deps, true),
    MediaProvider: [
      {
        identifier: PLEX_LIBRARY_IDENTIFIER,
        title: 'Library',
        types: 'video',
        protocols: 'stream',
        Feature: [
          { key: '/library/sections', type: 'content', Directory: dirs },
          { key: '/hubs/search', type: 'search' },
          { key: '/library/metadata', type: 'metadata' },
          { key: '/:/rate', type: 'rate' },
          { key: '/photo/:/transcode', type: 'imagetranscoder' },
          { key: '/hubs/promoted', type: 'promoted' },
          { key: '/hubs/continueWatching', type: 'continuewatching' },
          {
            key: '/actions',
            type: 'actions',
            Action: [{ id: 'removeFromContinueWatching', key: '/actions/removeFromContinueWatching' }],
          },
          { flavor: 'universal', key: '/playlists', type: 'playlist' },
          { flavor: 'universal', key: '/playQueues', type: 'playqueue' },
          { key: '/library/collections', type: 'collection' },
          { scrobbleKey: '/:/scrobble', type: 'watched', unscrobbleKey: '/:/unscrobble' },
        ],
      },
    ],
  };
  sendPlex(req, res, mc);
}

export function handleServers(req: IncomingMessage, res: ServerResponse, deps: PlexDeps): void {
  const st = deps.store.getState();
  const hostHeader = (req.headers.host ?? `127.0.0.1:${deps.config.plexPort}`).split(':')[0];
  const mc: MediaContainer = {
    size: 1,
    Server: [
      {
        name: deps.config.plexServerName,
        host: hostHeader,
        address: hostHeader,
        port: deps.config.advertisePort || deps.config.plexPort,
        machineIdentifier: st.machineIdentifier,
        version: deps.config.serverVersion,
      },
    ],
  };
  sendPlex(req, res, mc);
}

export function handleMyPlexAccount(req: IncomingMessage, res: ServerResponse, deps: PlexDeps): void {
  const st = deps.store.getState();
  const claimed = Boolean(st.claimed && st.plexToken);
  const mc: MediaContainer = {
    _tag: 'MyPlex',
    authToken: claimed ? 'redacted' : '',
    username: st.ownerUsername ?? '',
    mappingState: claimed ? 'mapped' : 'unknown',
    mappingError: '',
    signInState: claimed ? 'ok' : 'none',
    publicAddress: '',
    publicPort: deps.config.advertisePort || deps.config.plexPort,
    privateAddress: deps.registrar.getStatus().lanAddresses[0] ?? '127.0.0.1',
    privatePort: deps.config.plexPort,
    subscriptionFeatures: '',
    subscriptionActive: false,
    subscriptionState: 'Inactive',
  };
  sendPlex(req, res, mc);
}

export async function handleMyPlexClaim(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): Promise<void> {
  // CORS reflects any Origin, and every LAN request is trusted before the first claim, so without this
  // any website open in a LAN browser could claim the server for its author.
  if (req.headers.origin !== 'https://app.plex.tv' && !isSameOrigin(req)) {
    sendHttpError(res, 403, 'Cross-origin request refused');
    return;
  }
  const st = deps.store.getState();
  // A rebound DNS name passes the check above, and before the first claim no token is needed.
  if (!(st.claimed && st.plexToken) && !hasUnforgeableHost(req)) {
    sendHttpError(res, 403, 'Claim this server from its admin panel or by its IP address');
    return;
  }
  if (st.claimed && st.plexToken && !(await isOwnerToken(ctx.token, deps, ctx.remoteAddress))) {
    sendHttpError(res, 403, 'Only the server owner may do this');
    return;
  }
  const token = (ctx.url.searchParams.get('token') ?? '').trim();
  if (token) {
    try {
      await deps.registrar.claimWithCode(token);
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err));
      sendHttpError(res, err instanceof PlexTvDisabledError ? 409 : 400, msg);
      return;
    }
  }
  handleMyPlexAccount(req, res, deps);
}

export function handlePrefs(req: IncomingMessage, res: ServerResponse, deps: PlexDeps): void {
  const st = deps.store.getState();
  const settings: PlexNode[] = [
    {
      id: 'FriendlyName',
      label: 'Friendly name',
      summary: 'This name will be used to identify this media server to other computers on your network.',
      type: 'text',
      default: '',
      value: deps.config.plexServerName,
      hidden: false,
      advanced: false,
      group: 'general',
    },
    {
      id: 'OnDeckWindow',
      label: 'Weeks to consider for Continue Watching',
      summary: 'Movies not watched in this many weeks leave Continue Watching.',
      type: 'int',
      default: 16,
      value: 16,
      hidden: false,
      advanced: true,
      group: 'library',
    },
    {
      id: 'OnDeckLimit',
      label: 'Maximum number of Continue Watching items which will appear.',
      summary: 'Limits the number of shows which will appear in Continue Watching.',
      type: 'int',
      default: 40,
      value: 40,
      hidden: false,
      advanced: true,
      group: 'library',
    },
    {
      id: 'OnDeckIncludePremieres',
      label: 'Include season premieres in Continue Watching',
      summary: 'Unfinished series, including season premieres, remain eligible regardless of age.',
      type: 'bool',
      default: true,
      value: true,
      hidden: false,
      advanced: true,
      group: 'library',
    },
    {
      id: 'MachineIdentifier',
      label: '',
      summary: '',
      type: 'text',
      default: '',
      value: st.machineIdentifier,
      hidden: true,
      advanced: false,
      group: '',
    },
    {
      id: 'PublishServerOnPlexOnlineKey',
      label: 'Publish server on Plex Online',
      summary: '',
      type: 'bool',
      default: false,
      value: Boolean(st.claimed),
      hidden: false,
      advanced: false,
      group: 'network',
    },
    {
      id: 'ManualPortMappingMode',
      label: 'Manually specify public port',
      summary: '',
      type: 'bool',
      default: false,
      value: false,
      hidden: false,
      advanced: false,
      group: 'network',
    },
    {
      id: 'ManualPortMappingPort',
      label: '',
      summary: '',
      type: 'int',
      default: 32400,
      value: deps.config.advertisePort || deps.config.plexPort,
      hidden: true,
      advanced: false,
      group: '',
    },
    {
      id: 'secureConnections',
      label: 'Secure connections',
      summary: '',
      type: 'int',
      default: 1,
      value: 1,
      hidden: false,
      advanced: true,
      group: 'network',
      enumValues: '1:Preferred|0:Required',
    },
    {
      id: 'customConnections',
      label: 'Custom server access URLs',
      summary: '',
      type: 'text',
      default: '',
      value: '',
      hidden: false,
      advanced: true,
      group: 'network',
    },
    {
      id: 'WanPerStreamMaxUploadRate',
      label: 'Limit remote stream bitrate',
      summary: '',
      type: 'int',
      default: 0,
      value: 0,
      hidden: false,
      advanced: false,
      group: 'network',
    },
    {
      id: 'TranscoderTempDirectory',
      label: 'Transcoder temporary directory',
      summary: '',
      type: 'text',
      default: '',
      value: '', // The real directory is a server path, which clients have no use for.
      hidden: false,
      advanced: true,
      group: 'transcoder',
    },
    {
      id: 'HardwareAcceleratedCodecs',
      label: 'Use hardware acceleration when available',
      summary: '',
      type: 'bool',
      default: true,
      value: false,
      hidden: false,
      advanced: false,
      group: 'transcoder',
    },
    {
      id: 'TranscodeCountLimit',
      label: 'Maximum simultaneous video transcode',
      summary: '',
      type: 'int',
      default: 0,
      value: 0,
      hidden: false,
      advanced: true,
      group: 'transcoder',
    },
    {
      id: 'sendCrashReports',
      label: 'Send crash reports to Plex',
      summary: '',
      type: 'bool',
      default: false,
      value: false,
      hidden: false,
      advanced: false,
      group: 'general',
    },
    {
      id: 'logDebug',
      label: 'Enable Plex Media Server debug logging',
      summary: '',
      type: 'bool',
      default: false,
      value: deps.config.logLevel === 'debug',
      hidden: false,
      advanced: false,
      group: 'general',
    },
  ];
  sendPlex(req, res, { size: settings.length, Setting: settings });
}

export function handleClientProfiles(req: IncomingMessage, res: ServerResponse): void {
  sendPlex(req, res, {
    size: CLIENT_PROFILE_NAMES.length,
    Profile: CLIENT_PROFILE_NAMES.map((name) => ({ key: name, title: name })),
  });
}

export function handleAccounts(req: IncomingMessage, res: ServerResponse, deps: PlexDeps): void {
  const st = deps.store.getState();
  const name = st.ownerUsername || 'owner';
  sendPlex(req, res, {
    size: 1,
    identifier: 'com.plexapp.system.accounts',
    Account: [
      {
        id: 1,
        key: '/accounts/1',
        name,
        defaultAudioLanguage: 'zh',
        autoSelectAudio: true,
        defaultSubtitleLanguage: 'zh',
        subtitleMode: 1,
        thumb: st.ownerThumb ?? '',
      },
    ],
  });
}

export function handleDevices(req: IncomingMessage, res: ServerResponse, deps: PlexDeps): void {
  const st = deps.store.getState();
  sendPlex(req, res, {
    size: 1,
    Device: [
      {
        id: 1,
        name: deps.config.plexServerName,
        platform: 'Linux',
        clientIdentifier: st.machineIdentifier,
        createdAt: Math.floor(Date.now() / 1000),
      },
    ],
  });
}

export function handleStatusSessions(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
): void {
  const list = visibleSessions(ctx, deps);
  const metadata: PlexNode[] = list.map((s) => ({
    _tag: 'Video',
    ratingKey: s.ratingKey,
    key: `/library/metadata/${s.ratingKey}`,
    title: s.title,
    type: 'movie',
    viewOffset: s.positionMs,
    duration: s.durationMs,
    sessionKey: s.sessionId,
    Player: {
      machineIdentifier: s.clientId,
      platform: s.platform,
      product: s.product,
      state: s.state,
    },
    Session: {
      id: s.sessionId,
      bandwidth: 0,
      location: 'lan',
    },
  }));
  sendPlex(req, res, { size: metadata.length, Metadata: metadata });
}

const EVENT_KEEPALIVE_MS = 20_000;

export function handleEventSource(
  res: ServerResponse,
  ctx: PlexRequestContext,
  deps: PlexDeps,
  keepaliveMs = EVENT_KEEPALIVE_MS,
): void {
  if (res.destroyed) return; // The client left while being authenticated: 'close' will not come again.
  const { access } = ctx;
  if (!isGrantStillValid(access, deps)) {
    sendHttpError(res, 401);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('event: ping\ndata: {}\n\n');
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }
    // The stream stays open indefinitely, so withdrawn access has to be looked for.
    if (!isGrantStillValid(access, deps)) {
      clearInterval(timer);
      res.end();
      return;
    }
    res.write(': keepalive\n\n');
  }, keepaliveMs);
  timer.unref?.();
  res.on('close', () => {
    clearInterval(timer);
  });
}
