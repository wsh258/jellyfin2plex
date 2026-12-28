import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isPrivateIp, type AppConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { mayTrustLanAddress } from '../net/origin.js';
import { parseRequestUrl } from '../net/requestTarget.js';
import { AddressBuckets, refill, type Bucket } from '../net/tokenBucket.js';
import { PlexTvError, type PlexTvClient } from '../plextv/client.js';
import type { PersistentState, Store } from '../store.js';
import type { PlexDeps } from './types.js';

const log = createLogger('plex-auth');

// Only refusals are cached. Accepted tokens are kept in the stored state, so that removing one there
// revokes it from the next request on.
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
// plex.tv could not be asked, so there is no verdict; this only stops a busy client hammering it.
const UNVERIFIED_CACHE_TTL_MS = 5 * 1000;
const SYNC_COOLDOWN_MS = 15 * 1000;
const REFUSAL_WARN_INTERVAL_MS = 10 * 60 * 1000;
const OWNER_TOKENS_MAX = 100;
// Anyone who can reach the server can make it look an unknown token up, so what that costs is bounded.
// The limit on length is generous because Plex issues JWTs.
const UNKNOWN_TOKEN_MAX_LENGTH = 4096;
const NEGATIVE_CACHE_MAX = 1000;
// Per address first, so that one address cannot use up what everybody else needs.
const ADDRESS_LOOKUPS = { burst: 10, refillMs: 3000 };
const ALL_LOOKUPS = { burst: 60, refillMs: 1000 };
const LIMITED_ADDRESSES_MAX = 1000;
const LIMIT_WARN_INTERVAL_MS = 10 * 60 * 1000;
// How long plex.tv's answer about a token on the access list is relied on, and a request waits for it.
const LISTED_OWNER_TTL_MS = { owner: 24 * 60 * 60 * 1000, other: 24 * 60 * 60 * 1000, unverified: 5 * 60 * 1000 };
const LISTED_OWNER_WAIT_MS = 3000;
const LISTED_OWNERS_MAX = 1000;

const negativeTokenCache = new Map<string, number>();
const inFlightTokenChecks = new Map<string, Promise<boolean>>();
/** By token hash: whether a token on the access list is one of the owner's own devices. */
const listedOwners = new Map<string, { isOwner: boolean; until: number }>();
const inFlightListedChecks = new Map<string, Promise<void>>();
let lastDynamicSyncAt = 0;
let lastRefusalWarnAt = 0;
const addressBuckets = new AddressBuckets(ADDRESS_LOOKUPS, LIMITED_ADDRESSES_MAX);
let globalBucket: Bucket | undefined;
let lastLimitWarnAt = 0;

/** Forgets every cached token verdict, so that tokens from a previous claim stop working at once. */
export function resetAuthCaches(): void {
  negativeTokenCache.clear();
  inFlightTokenChecks.clear();
  listedOwners.clear();
  inFlightListedChecks.clear();
  lastDynamicSyncAt = 0;
  lastRefusalWarnAt = 0;
  addressBuckets.clear();
  globalBucket = undefined;
  lastLimitWarnAt = 0;
}

/** Accounts for one plex.tv lookup of an unknown token, or says that it may not be made yet. */
function takeLookupBudget(address: string): boolean {
  const now = Date.now();
  const own = addressBuckets.get(address, now);
  const all = refill(globalBucket, ALL_LOOKUPS, now);
  const allowed = own.left >= 1 && all.left >= 1;
  if (allowed) {
    own.left -= 1;
    all.left -= 1;
  }
  globalBucket = all;
  addressBuckets.set(address, own);

  if (!allowed && now - lastLimitWarnAt >= LIMIT_WARN_INTERVAL_MS) {
    lastLimitWarnAt = now;
    log.warn('Too many unknown Plex tokens: refusing some without asking plex.tv', { ip: address });
  }
  return allowed;
}

function rememberRefusal(tokenHash: string, ttlMs: number): void {
  const now = Date.now();
  negativeTokenCache.delete(tokenHash);
  if (negativeTokenCache.size >= NEGATIVE_CACHE_MAX) {
    for (const [hash, until] of negativeTokenCache) {
      if (until <= now) negativeTokenCache.delete(hash);
    }
  }
  while (negativeTokenCache.size >= NEGATIVE_CACHE_MAX) {
    negativeTokenCache.delete(negativeTokenCache.keys().next().value!);
  }
  negativeTokenCache.set(tokenHash, now + ttlMs);
}

/**
 * Every accepted token acts as the one mapped Jellyfin user, so people the Plex server is shared with
 * are only let in when the operator has chosen that user.
 */
function isSharingAllowed(config: AppConfig): boolean {
  return Boolean(config.jellyfinUserId || config.jellyfinUsername);
}

function isKnownOwnerToken(token: string, st: PersistentState): boolean {
  return token === st.plexToken || st.ownerTokens.some((owner) => owner.token === token);
}

function isStoredToken(token: string, st: PersistentState, config: AppConfig): boolean {
  return isKnownOwnerToken(token, st) || (isSharingAllowed(config) && st.sharedTokens.includes(token));
}

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * What a request was let in on, for access which outlives it (session URLs, the event stream): the LAN
 * bypass, or else the hash of a stored token.
 */
export type AccessGrant = string;
export const LAN_BYPASS: AccessGrant = 'lan-bypass';

const isClaimed = (st: PersistentState) => st.claimed && Boolean(st.plexToken);

export function isGrantStillValid(grant: AccessGrant | undefined, deps: PlexDeps): boolean {
  const st = deps.store.getState();
  if (grant === LAN_BYPASS) return deps.config.allowUnauthenticatedLan || !isClaimed(st);
  const candidates = [st.plexToken, ...st.ownerTokens.map((owner) => owner.token), ...st.sharedTokens];
  return candidates.some(
    (token) => token !== undefined && hashToken(token) === grant && isStoredToken(token, st, deps.config),
  );
}

const OWNER_NAMESPACE = 'own';
const LAN_NAMESPACE = 'lan';
const SESSION_KEY_MAX = 64; // What the playback managers keep of a session id.

/**
 * Whose playback sessions a request acts on. The session ids come from clients and are listed by
 * /status/sessions, so on their own they would let anyone stop or replace anyone else's playback.
 */
export function sessionNamespace(ctx: PlexRequestContext, deps: PlexDeps): string {
  const st = deps.store.getState();
  if (!ctx.token || !isClaimed(st) || !isStoredToken(ctx.token, st, deps.config)) return LAN_NAMESPACE;
  const tokenHash = hashToken(ctx.token);
  const isOwner = isKnownOwnerToken(ctx.token, st) || listedOwners.get(tokenHash)?.isOwner;
  return isOwner ? OWNER_NAMESPACE : `t${tokenHash.slice(0, 12)}`;
}

/** The key under which a client's session id is held here. It is never sent to clients. */
export function internalSessionKey(namespace: string, clientSessionId: string): string {
  const clean = clientSessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  const key = `${namespace}-${clean}`;
  if (clean === clientSessionId && key.length <= SESSION_KEY_MAX) return key;
  // Stripping characters or cutting to length must not make two ids into one.
  const digest = hashToken(clientSessionId).slice(0, 16);
  return `${key.slice(0, SESSION_KEY_MAX - digest.length - 1)}-${digest}`;
}

/** The owner, and clients let in by the LAN bypass, see every session; anyone else only their own. */
export function canSeeSession(sessionOwner: string, ctx: PlexRequestContext, deps: PlexDeps): boolean {
  const namespace = sessionNamespace(ctx, deps);
  return ctx.access === LAN_BYPASS || namespace === OWNER_NAMESPACE || namespace === sessionOwner;
}

export type OwnerVerdict = 'owner' | 'other' | 'unverified';

/** Asks plex.tv whose token this is. Only "owner" and "other" are definite answers. */
export async function askTokenOwner(
  token: string,
  client: PlexTvClient,
  store: Store,
): Promise<{ verdict: OwnerVerdict; username?: string }> {
  try {
    const user = await client.getUser(token);
    // Read after waiting: the server may have been unclaimed meanwhile.
    const cur = store.getState();
    if (!cur.claimed || !cur.ownerId || user.id !== cur.ownerId) return { verdict: 'other' };
    return { verdict: 'owner', username: user.username };
  } catch (err) {
    if (err instanceof PlexTvError && (err.status === 401 || err.status === 403)) return { verdict: 'other' };
    log.debug('Token verification failed', { err: err instanceof Error ? err.message : String(err) });
    return { verdict: 'unverified' };
  }
}

/** Asks plex.tv whose token this is, and remembers it if it is the owner's. */
async function verifyOwnerToken(token: string, deps: PlexDeps): Promise<OwnerVerdict> {
  if (!deps.config.enablePlexTv) return 'unverified';
  const { verdict, username } = await askTokenOwner(token, deps.registrar.serverClient, deps.store);
  if (verdict === 'owner') {
    const cur = deps.store.getState();
    if (!isKnownOwnerToken(token, cur)) {
      const ownerTokens = [...cur.ownerTokens, { token, verifiedAt: Date.now() }].slice(-OWNER_TOKENS_MAX);
      deps.store.updateState({ ownerTokens });
      log.info('Accepted verified owner device token', { username });
    }
  }
  return verdict;
}

/** True only for the server's own token or one plex.tv confirms is the owner's. */
export async function isOwnerToken(token: string, deps: PlexDeps, remoteAddress: string): Promise<boolean> {
  if (!token) return false;
  if (isKnownOwnerToken(token, deps.store.getState())) return true;
  if (token.length > UNKNOWN_TOKEN_MAX_LENGTH || !takeLookupBudget(remoteAddress)) return false;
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
  /** Set whenever authenticated. */
  access?: AccessGrant;
  isLan: boolean;
  remoteAddress: string;
  /** A LAN request which may be let in without a token: not one a website could have made. */
  trustedLan: boolean;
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
  const trustedLan = isLan && mayTrustLanAddress(req);

  const st = store.getState();
  let access: AccessGrant | undefined;

  if (!isClaimed(st)) {
    // Before claiming, allow LAN access so initial setup/testing works smoothly. LAN only:
    // ALLOW_UNAUTHENTICATED_LAN must not open an unclaimed server to the internet.
    if (trustedLan) access = LAN_BYPASS;
  } else if (config.allowUnauthenticatedLan && trustedLan) {
    access = LAN_BYPASS;
  } else if (token && isStoredToken(token, st, config)) {
    access = hashToken(token);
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
    authenticated: access !== undefined,
    access,
    isLan,
    remoteAddress: remoteIp ?? '',
    trustedLan,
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
  if (!(await admitRequest(ctx, deps))) return false;
  await identifyListedToken(ctx.token, deps);
  return true;
}

/**
 * The access list also holds the owner's own devices, without saying which they are, so plex.tv is asked
 * once about each token in use. The answer only decides whose playback sessions the token acts on: access
 * still rests on the list, so that a device taken off it is refused as promptly as anyone else.
 */
async function identifyListedToken(token: string, deps: PlexDeps): Promise<void> {
  const st = deps.store.getState();
  if (!token || !deps.config.enablePlexTv || !isClaimed(st)) return;
  if (isKnownOwnerToken(token, st) || !isStoredToken(token, st, deps.config)) return;

  const tokenHash = hashToken(token);
  const known = listedOwners.get(tokenHash);
  if (known && Date.now() < known.until) return;

  let check = inFlightListedChecks.get(tokenHash);
  if (!check) {
    const run: Promise<void> = askTokenOwner(token, deps.registrar.serverClient, deps.store).then(({ verdict }) => {
      // Forgotten meanwhile: the answer is about a previous claim.
      if (inFlightListedChecks.get(tokenHash) !== run) return;
      inFlightListedChecks.delete(tokenHash);
      // Without an answer, what was known before still holds.
      const isOwner = verdict === 'unverified' ? (known?.isOwner ?? false) : verdict === 'owner';
      listedOwners.delete(tokenHash);
      if (listedOwners.size >= LISTED_OWNERS_MAX) listedOwners.delete(listedOwners.keys().next().value!);
      listedOwners.set(tokenHash, { isOwner, until: Date.now() + LISTED_OWNER_TTL_MS[verdict] });
    });
    inFlightListedChecks.set(tokenHash, run);
    check = run;
  }
  // Only a first answer is worth waiting for, and a slow plex.tv must not hold playback up.
  if (known) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([check, new Promise<void>((resolve) => (timer = setTimeout(resolve, LISTED_OWNER_WAIT_MS)))]);
  clearTimeout(timer);
}

async function admitRequest(ctx: PlexRequestContext, deps: PlexDeps): Promise<boolean> {
  if (ctx.authenticated) return true;
  if (!ctx.token) return false;

  const st = deps.store.getState();
  if (!isClaimed(st)) return false;
  // Keyed by hash, so that tokens are not held on to.
  const tokenHash = hashToken(ctx.token);
  const admit = () => {
    ctx.authenticated = true;
    ctx.access = tokenHash;
    return true;
  };
  if (isStoredToken(ctx.token, st, deps.config)) return admit();
  if (!deps.config.enablePlexTv) {
    if (!isSharingAllowed(deps.config)) warnOwnerOnly('disabled');
    return false;
  }

  if (ctx.token.length > UNKNOWN_TOKEN_MAX_LENGTH) return false;

  const cachedFailUntil = negativeTokenCache.get(tokenHash);
  if (cachedFailUntil && Date.now() < cachedFailUntil) {
    return false;
  }

  const existingCheck = inFlightTokenChecks.get(tokenHash);
  if (existingCheck) {
    return (await existingCheck) && admit();
  }

  // Not cached when refused here, so that a genuine new device gets in on a later attempt.
  if (!takeLookupBudget(ctx.remoteAddress)) return false;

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
        if (deps.store.getState().sharedTokens.includes(ctx.token)) return true;
      }

      // 2. Fallback: verify directly with servers.plex.tv/api/v2/user (owner token check)
      const verdict = await verifyOwnerToken(ctx.token, deps);
      if (verdict === 'owner') return true;
      const ttl = verdict === 'other' ? NEGATIVE_CACHE_TTL_MS : UNVERIFIED_CACHE_TTL_MS;
      rememberRefusal(tokenHash, ttl);
      if (!sharing) warnOwnerOnly(verdict);
      return false;
    } finally {
      inFlightTokenChecks.delete(tokenHash);
    }
  })();

  inFlightTokenChecks.set(tokenHash, checkPromise);
  return (await checkPromise) && admit();
}
