import type { IncomingMessage } from 'node:http';
import { isPrivateIp, type AppConfig } from '../config.js';
import { createLogger } from '../logger.js';
import type { Store } from '../store.js';
import type { PlexDeps } from './types.js';

const log = createLogger('plex-auth');

const POSITIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const SYNC_COOLDOWN_MS = 15 * 1000;

const verifiedTokenCache = new Map<string, number>();
const negativeTokenCache = new Map<string, number>();
const inFlightTokenChecks = new Map<string, Promise<boolean>>();
let lastDynamicSyncAt = 0;

/** Forgets every cached token verdict, so that tokens from a previous claim stop working at once. */
export function resetAuthCaches(): void {
  verifiedTokenCache.clear();
  negativeTokenCache.clear();
  inFlightTokenChecks.clear();
  lastDynamicSyncAt = 0;
}

export interface PlexRequestContext {
  url: URL;
  token: string;
  authenticated: boolean;
  isLan: boolean;
  clientId: string;
  product: string;
  platform: string;
  platformVersion: string;
  device: string;
  deviceName: string;
  profileName: string;
  profileExtra: string;
  sessionId: string;
  containerStart: number;
  containerSize: number;
  includeCollections: boolean;
}

function getHeaderOrQuery(req: IncomingMessage, url: URL, headerName: string, queryName?: string): string {
  const hv = req.headers[headerName.toLowerCase()];
  if (typeof hv === 'string' && hv.trim()) return hv.trim();
  if (Array.isArray(hv) && hv[0]?.trim()) return hv[0].trim();
  const qk = queryName ?? headerName;
  for (const [k, v] of url.searchParams.entries()) {
    if (k.toLowerCase() === qk.toLowerCase() && v.trim()) {
      return v.trim();
    }
  }
  return '';
}

function parseIntParam(raw: string, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export function buildPlexContext(req: IncomingMessage, config: AppConfig, store: Store): PlexRequestContext {
  const host = req.headers.host ?? `127.0.0.1:${config.plexPort}`;
  const url = new URL(req.url ?? '/', `http://${host}`);

  const token = getHeaderOrQuery(req, url, 'X-Plex-Token');
  const remoteIp = req.socket.remoteAddress;
  const isLan = isPrivateIp(remoteIp);

  const st = store.getState();
  let authenticated = false;

  if (!st.claimed || !st.plexToken) {
    // Before claiming, allow LAN access so initial setup/testing works smoothly.
    authenticated = isLan || config.allowUnauthenticatedLan;
  } else if (token) {
    if (token === st.plexToken || st.sharedTokens.includes(token)) {
      authenticated = true;
    }
  }

  if (!authenticated && config.allowUnauthenticatedLan && isLan) {
    authenticated = true;
  }

  const containerStart = parseIntParam(
    getHeaderOrQuery(req, url, 'X-Plex-Container-Start'),
    0,
  );
  const containerSize = parseIntParam(
    getHeaderOrQuery(req, url, 'X-Plex-Container-Size'),
    0,
  );

  return {
    url,
    token,
    authenticated,
    isLan,
    clientId: getHeaderOrQuery(req, url, 'X-Plex-Client-Identifier') || 'unknown-client',
    product: getHeaderOrQuery(req, url, 'X-Plex-Product'),
    platform: getHeaderOrQuery(req, url, 'X-Plex-Platform'),
    platformVersion: getHeaderOrQuery(req, url, 'X-Plex-Platform-Version'),
    device: getHeaderOrQuery(req, url, 'X-Plex-Device'),
    deviceName: getHeaderOrQuery(req, url, 'X-Plex-Device-Name'),
    profileName: getHeaderOrQuery(req, url, 'X-Plex-Client-Profile-Name'),
    profileExtra: getHeaderOrQuery(req, url, 'X-Plex-Client-Profile-Extra'),
    sessionId:
      getHeaderOrQuery(req, url, 'X-Plex-Session-Identifier') ||
      getHeaderOrQuery(req, url, 'X-Plex-Session-Id') ||
      url.searchParams.get('session') ||
      '',
    containerStart,
    containerSize,
    includeCollections: url.searchParams.get('includeCollections') === '1',
  };
}

export async function authenticateRequest(ctx: PlexRequestContext, deps: PlexDeps): Promise<boolean> {
  if (ctx.authenticated) return true;
  if (!ctx.token) return false;

  const st = deps.store.getState();
  if (!st.claimed || !st.plexToken) return false;
  if (ctx.token === st.plexToken || st.sharedTokens.includes(ctx.token)) {
    ctx.authenticated = true;
    return true;
  }

  const now = Date.now();
  const cachedOkUntil = verifiedTokenCache.get(ctx.token);
  if (cachedOkUntil && now < cachedOkUntil) {
    ctx.authenticated = true;
    return true;
  }
  const cachedFailUntil = negativeTokenCache.get(ctx.token);
  if (cachedFailUntil && now < cachedFailUntil) {
    return false;
  }

  const existingCheck = inFlightTokenChecks.get(ctx.token);
  if (existingCheck) {
    const ok = await existingCheck;
    if (ok) ctx.authenticated = true;
    return ok;
  }

  const checkPromise = (async (): Promise<boolean> => {
    try {
      // 1. Trigger throttled access_tokens.xml sync (picks up newly signed-in devices like PS5 / Web)
      if (Date.now() - lastDynamicSyncAt >= SYNC_COOLDOWN_MS) {
        lastDynamicSyncAt = Date.now();
        await deps.registrar.syncSharedTokens();
        if (deps.store.getState().sharedTokens.includes(ctx.token)) {
          verifiedTokenCache.set(ctx.token, Date.now() + POSITIVE_CACHE_TTL_MS);
          return true;
        }
      }

      // 2. Fallback: verify directly with servers.plex.tv/api/v2/user (owner token check)
      const user = await deps.registrar.serverClient.getUser(ctx.token);
      const cur = deps.store.getState();
      if (cur.ownerId && user.id === cur.ownerId) {
        verifiedTokenCache.set(ctx.token, Date.now() + POSITIVE_CACHE_TTL_MS);
        if (!cur.sharedTokens.includes(ctx.token)) {
          deps.store.updateState({ sharedTokens: [...cur.sharedTokens, ctx.token] });
        }
        log.info('Accepted verified owner device token', {
          username: user.username,
          client: ctx.product || ctx.platform || undefined,
        });
        return true;
      }
      negativeTokenCache.set(ctx.token, Date.now() + NEGATIVE_CACHE_TTL_MS);
      return false;
    } catch (err) {
      log.debug('Dynamic token verification failed', {
        err: err instanceof Error ? err.message : String(err),
      });
      negativeTokenCache.set(ctx.token, Date.now() + NEGATIVE_CACHE_TTL_MS);
      return false;
    } finally {
      inFlightTokenChecks.delete(ctx.token);
    }
  })();

  inFlightTokenChecks.set(ctx.token, checkPromise);
  const ok = await checkPromise;
  if (ok) ctx.authenticated = true;
  return ok;
}
