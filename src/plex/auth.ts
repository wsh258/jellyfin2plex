import type { IncomingMessage } from 'node:http';
import { isPrivateIp, type AppConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { parseRequestUrl } from '../net/requestTarget.js';
import { PlexTvError } from '../plextv/client.js';
import type { PersistentState, Store } from '../store.js';
import type { PlexDeps } from './types.js';

const log = createLogger('plex-auth');

const POSITIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
// plex.tv could not be asked, so there is no verdict; this only stops a busy client hammering it.
const UNVERIFIED_CACHE_TTL_MS = 5 * 1000;
const SYNC_COOLDOWN_MS = 15 * 1000;
const REFUSAL_WARN_INTERVAL_MS = 10 * 60 * 1000;
const OWNER_TOKENS_MAX = 100;

const verifiedTokenCache = new Map<string, number>();
const negativeTokenCache = new Map<string, number>();
const inFlightTokenChecks = new Map<string, Promise<boolean>>();
let lastDynamicSyncAt = 0;
let lastRefusalWarnAt = 0;

/** Forgets every cached token verdict, so that tokens from a previous claim stop working at once. */
export function resetAuthCaches(): void {
  verifiedTokenCache.clear();
  negativeTokenCache.clear();
  inFlightTokenChecks.clear();
  lastDynamicSyncAt = 0;
  lastRefusalWarnAt = 0;
}

/**
 * Every accepted token acts as the one mapped Jellyfin user, so people the Plex server is shared with
 * are only let in when the operator has chosen that user.
 */
function isSharingAllowed(config: AppConfig): boolean {
  return Boolean(config.jellyfinUserId || config.jellyfinUsername);
}

function isKnownOwnerToken(token: string, st: PersistentState): boolean {
  return token === st.plexToken || st.ownerTokens.includes(token);
}

function isStoredToken(token: string, st: PersistentState, config: AppConfig): boolean {
  return isKnownOwnerToken(token, st) || (isSharingAllowed(config) && st.sharedTokens.includes(token));
}

type OwnerVerdict = 'owner' | 'other' | 'unverified';

/** Asks plex.tv whose token this is, and remembers it if it is the owner's. */
async function verifyOwnerToken(token: string, deps: PlexDeps): Promise<OwnerVerdict> {
  if (!deps.config.enablePlexTv) return 'unverified';
  try {
    const user = await deps.registrar.serverClient.getUser(token);
    // Read after waiting: the server may have been unclaimed meanwhile.
    const cur = deps.store.getState();
    if (!cur.claimed || !cur.ownerId || user.id !== cur.ownerId) return 'other';
    if (!cur.ownerTokens.includes(token)) {
      deps.store.updateState({ ownerTokens: [...cur.ownerTokens, token].slice(-OWNER_TOKENS_MAX) });
      log.info('Accepted verified owner device token', { username: user.username });
    }
    return 'owner';
  } catch (err) {
    if (err instanceof PlexTvError && (err.status === 401 || err.status === 403)) return 'other';
    log.debug('Dynamic token verification failed', { err: err instanceof Error ? err.message : String(err) });
    return 'unverified';
  }
}

/** True only for the server's own token or one plex.tv confirms is the owner's. */
export async function isOwnerToken(token: string, deps: PlexDeps): Promise<boolean> {
  if (!token) return false;
  if (isKnownOwnerToken(token, deps.store.getState())) return true;
  return (await verifyOwnerToken(token, deps)) === 'owner';
}

function warnOwnerOnly(verdict: OwnerVerdict | 'disabled'): void {
  if (Date.now() - lastRefusalWarnAt < REFUSAL_WARN_INTERVAL_MS) return;
  lastRefusalWarnAt = Date.now();
  if (verdict === 'disabled') {
    log.warn(
      'Refused an unknown Plex token: plex.tv is disabled (ENABLE_PLEX_TV=false), so only tokens already stored on this server are accepted. To accept new devices, set ENABLE_PLEX_TV=true.',
    );
    return;
  }
  const reason =
    verdict === 'other'
      ? 'Refused a Plex token that does not belong to the server owner'
      : 'Refused a Plex token because plex.tv could not be asked whether it belongs to the server owner';
  log.warn(
    `${reason}. Only the owner may use the server while no Jellyfin user is chosen; to share it, set JELLYFIN_USERNAME to a dedicated non-admin Jellyfin user.`,
  );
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
  const url = parseRequestUrl(req);

  const token = getHeaderOrQuery(req, url, 'X-Plex-Token');
  const remoteIp = req.socket.remoteAddress;
  const isLan = isPrivateIp(remoteIp);

  const st = store.getState();
  let authenticated = false;

  if (!st.claimed || !st.plexToken) {
    // Before claiming, allow LAN access so initial setup/testing works smoothly.
    authenticated = isLan || config.allowUnauthenticatedLan;
  } else if (token) {
    if (isStoredToken(token, st, config)) {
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
  if (isStoredToken(ctx.token, st, deps.config)) {
    ctx.authenticated = true;
    return true;
  }
  if (!deps.config.enablePlexTv) {
    if (!isSharingAllowed(deps.config)) warnOwnerOnly('disabled');
    return false;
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

  const sharing = isSharingAllowed(deps.config);
  const checkPromise = (async (): Promise<boolean> => {
    try {
      // 1. Trigger throttled access_tokens.xml sync (picks up newly signed-in devices like PS5 / Web).
      // The list only grants access when sharing is allowed.
      if (sharing && Date.now() - lastDynamicSyncAt >= SYNC_COOLDOWN_MS) {
        lastDynamicSyncAt = Date.now();
        await deps.registrar.syncSharedTokens().catch((err) => {
          log.debug('Access token sync failed', { err: err instanceof Error ? err.message : String(err) });
        });
        if (deps.store.getState().sharedTokens.includes(ctx.token)) {
          verifiedTokenCache.set(ctx.token, Date.now() + POSITIVE_CACHE_TTL_MS);
          return true;
        }
      }

      // 2. Fallback: verify directly with servers.plex.tv/api/v2/user (owner token check)
      const verdict = await verifyOwnerToken(ctx.token, deps);
      if (verdict === 'owner') {
        verifiedTokenCache.set(ctx.token, Date.now() + POSITIVE_CACHE_TTL_MS);
        return true;
      }
      const ttl = verdict === 'other' ? NEGATIVE_CACHE_TTL_MS : UNVERIFIED_CACHE_TTL_MS;
      negativeTokenCache.set(ctx.token, Date.now() + ttl);
      if (!sharing) warnOwnerOnly(verdict);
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
