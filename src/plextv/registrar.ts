import { detectLanIPs, type AppConfig } from '../config.js';
import { createLogger, redactText } from '../logger.js';
import { askTokenOwner, resetAuthCaches } from '../plex/auth.js';
import type { Store } from '../store.js';
import { CertManager } from './cert.js';
import {
  buildAppIdentity,
  buildServerIdentity,
  PlexTvClient,
  PlexTvDisabledError,
  type PlexPin,
} from './client.js';
import { PubsubPresence, type PubsubStatus } from './pubsub.js';

const log = createLogger('registrar');

const PUBLISH_INTERVAL_MS = 30 * 60 * 1000;
// Owner tokens are asked about again once a day, a few per cycle: with the most that are stored (100)
// that is still a full pass in 10 hours.
const OWNER_RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;
const OWNER_RECHECKS_PER_CYCLE = 5;

export interface PendingPinSession {
  id: number;
  code: string;
  authUrl: string;
  createdAt: string;
  status: 'waiting' | 'claiming' | 'claimed' | 'error' | 'expired';
  error?: string;
}

export interface RegistrarStatus {
  enabled: boolean;
  claimed: boolean;
  machineIdentifier: string;
  ownerId?: number;
  ownerUsername?: string;
  ownerEmail?: string;
  ownerTitle?: string;
  lanAddresses: string[];
  publishedUris: string[];
  lastPublishAt?: string;
  lastPublishError?: string;
  certReady: boolean;
  certSubject?: string;
  certHash?: string;
  certNotAfter?: string;
  lastCsrError?: string;
  presence: PubsubStatus;
  sharedTokenCount: number;
  pendingPin?: PendingPinSession;
}

export interface RegistrarOptions {
  config: AppConfig;
  store: Store;
  onCertUpdated: (certPem: string, keyPem: string, hash: string) => void;
}

export class ClaimRefusedError extends Error {
  constructor(message = 'The server is already claimed; unclaim it in the admin panel first') {
    super(message);
    this.name = 'ClaimRefusedError';
  }
}

export class NotClaimedError extends Error {
  constructor(message = 'The server has not been claimed with a Plex account yet') {
    super(message);
    this.name = 'NotClaimedError';
  }
}

export class PlexRegistrar {
  private readonly config: AppConfig;
  private readonly store: Store;
  readonly serverClient: PlexTvClient;
  readonly appClient: PlexTvClient;
  readonly certManager: CertManager;
  readonly presence: PubsubPresence;

  private publishTimer: NodeJS.Timeout | null = null;
  private publishedUris: string[] = [];
  private lastPublishAt?: string;
  private lastPublishError?: string;
  private pendingPin?: PendingPinSession;
  private pinPollTimer: NodeJS.Timeout | null = null;
  private started = false;
  /** Bumped by unclaim(), so that work begun under an earlier claim cannot take effect. */
  private claimGeneration = 0;
  private activeSync: Promise<void> | null = null;
  private queuedSync: Promise<void> | null = null;
  private activeRecheck: Promise<void> | null = null;
  /** When each owner token was last asked about without a definite answer. */
  private readonly recheckFailures = new Map<string, number>();

  constructor(options: RegistrarOptions) {
    this.config = options.config;
    this.store = options.store;
    const st = this.store.getState();

    const isEnabled = () => this.config.enablePlexTv;
    this.serverClient = new PlexTvClient(
      buildServerIdentity(st.machineIdentifier, this.config.plexServerName, this.config.serverVersion),
      isEnabled,
    );
    this.appClient = new PlexTvClient(
      buildAppIdentity(st.clientIdentifier, this.config.plexServerName),
      isEnabled,
    );

    this.certManager = new CertManager({
      store: this.store,
      client: this.serverClient,
      onCertUpdated: (certPem, keyPem, hash) => {
        options.onCertUpdated(certPem, keyPem, hash);
        // Immediately re-publish with httpsEnabled=true once real cert arrives
        this.inBackground(this.publishNow());
      },
    });

    this.presence = new PubsubPresence({
      client: this.serverClient,
      isEnabled,
      getCredentials: () => {
        const cur = this.store.getState();
        return {
          ownerId: cur.ownerId,
          machineId: cur.machineIdentifier,
          token: cur.plexToken,
          ok: Boolean(this.config.enablePlexTv && cur.claimed && cur.plexToken && cur.ownerId),
        };
      },
      onCommand: (cmd) => {
        if (cmd === 'refreshCertificate') {
          const tok = this.store.getState().plexToken;
          if (tok) this.inBackground(this.certManager.ensureCertificate(tok, true));
        } else if (cmd === 'notifySharingChange' || cmd === 'notifyHomeChange') {
          this.inBackground(this.syncSharedTokens());
        }
      },
    });
  }

  /** Runs a task nobody awaits (timers, callbacks); an unhandled rejection would end the process. */
  private inBackground(task: Promise<unknown>): void {
    task.catch((err) => {
      log.warn('Background plex.tv task failed', { err: err instanceof Error ? err.message : String(err) });
    });
  }

  getStatus(): RegistrarStatus {
    const st = this.store.getState();
    const cert = this.certManager.loadStoredCert();
    return {
      enabled: this.config.enablePlexTv,
      claimed: Boolean(st.claimed && st.plexToken),
      machineIdentifier: st.machineIdentifier,
      ownerId: st.ownerId,
      ownerUsername: st.ownerUsername,
      ownerEmail: st.ownerEmail,
      ownerTitle: st.ownerTitle,
      lanAddresses: detectLanIPs(this.config.advertiseIp),
      publishedUris: [...this.publishedUris],
      lastPublishAt: this.lastPublishAt,
      lastPublishError: this.lastPublishError,
      certReady: Boolean(cert?.hash),
      certSubject: st.certSubject,
      certHash: st.certHash,
      certNotAfter: st.certNotAfter,
      lastCsrError: st.lastCsrError,
      presence: this.presence.getStatus(),
      sharedTokenCount: st.sharedTokens.length,
      pendingPin: this.pendingPin ? { ...this.pendingPin } : undefined,
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (!this.config.enablePlexTv) {
      log.info('plex.tv integration disabled (ENABLE_PLEX_TV=false)');
      return;
    }

    // Attempt claim from PLEX_CLAIM env var if not yet claimed
    const st = this.store.getState();
    if (!st.claimed && this.config.plexClaim) {
      try {
        log.info('Claiming server using PLEX_CLAIM environment variable...');
        await this.claimWithCode(this.config.plexClaim);
      } catch (err) {
        log.warn('PLEX_CLAIM failed (you can claim later via Admin UI)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.store.getState().claimed) {
      await this.activateAfterClaim();
      this.inBackground(this.reverifyOwnerTokens());
    }

    this.publishTimer = setInterval(() => {
      if (this.store.getState().claimed) {
        this.inBackground(this.publishNow());
        this.inBackground(this.syncSharedTokens());
        this.inBackground(this.reverifyOwnerTokens());
        const tok = this.store.getState().plexToken;
        if (tok) this.inBackground(this.certManager.ensureCertificate(tok, false));
      }
    }, PUBLISH_INTERVAL_MS);
    this.publishTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    if (this.publishTimer) {
      clearInterval(this.publishTimer);
      this.publishTimer = null;
    }
    if (this.pinPollTimer) {
      clearInterval(this.pinPollTimer);
      this.pinPollTimer = null;
    }
    this.presence.stop();
  }

  /** Stops an action which needs plex.tv before it does anything. */
  private assertEnabled(): void {
    if (!this.config.enablePlexTv) throw new PlexTvDisabledError();
  }

  private isClaimed(): boolean {
    const st = this.store.getState();
    return Boolean(st.claimed && st.plexToken);
  }

  private assertClaimable(generation: number): void {
    if (this.isClaimed()) throw new ClaimRefusedError();
    if (generation !== this.claimGeneration) {
      throw new ClaimRefusedError('The claim was cancelled because the server was unclaimed');
    }
  }

  async claimWithCode(claimToken: string): Promise<void> {
    await this.claim(claimToken, this.claimGeneration);
  }

  /** Releases the server from its Plex account. The machine identifier is kept. */
  unclaim(): void {
    this.claimGeneration++;
    if (this.pinPollTimer) {
      clearInterval(this.pinPollTimer);
      this.pinPollTimer = null;
    }
    this.pendingPin = undefined;
    this.presence.stop();
    this.store.updateState({
      claimed: false,
      plexToken: undefined,
      ownerId: undefined,
      ownerUsername: undefined,
      ownerEmail: undefined,
      ownerTitle: undefined,
      ownerThumb: undefined,
      sharedTokens: [],
      ownerTokens: [],
    });
    resetAuthCaches();
    this.recheckFailures.clear();
    this.publishedUris = [];
    this.lastPublishAt = undefined;
    this.lastPublishError = undefined;
    log.info('Server unclaimed');
  }

  private async claim(claimToken: string, generation: number): Promise<void> {
    this.assertEnabled();
    this.assertClaimable(generation);
    const clean = claimToken.trim();
    if (!clean.startsWith('claim-')) {
      throw new Error('Claim token must start with "claim-"');
    }
    const serverToken = await this.serverClient.exchangeClaim(clean);
    const owner = await this.serverClient.getUser(serverToken);
    // Checked again: another claim or an unclaim may have happened while waiting on plex.tv.
    this.assertClaimable(generation);

    this.store.updateState({
      claimed: true,
      plexToken: serverToken,
      ownerId: owner.id,
      ownerUsername: owner.username,
      ownerEmail: owner.email,
      ownerTitle: owner.friendlyName || owner.title || owner.username,
      ownerThumb: owner.thumb,
    });
    log.info('Server successfully claimed on plex.tv', { owner: owner.username, ownerId: owner.id });

    // A new claim may be for a different account, whose certificate subject differs.
    await this.activateAfterClaim(true);
  }

  async startPinClaim(): Promise<PendingPinSession> {
    this.assertEnabled();
    const generation = this.claimGeneration;
    this.assertClaimable(generation);
    const pin: PlexPin = await this.appClient.createPin();
    this.assertClaimable(generation);
    if (this.pinPollTimer) {
      clearInterval(this.pinPollTimer);
      this.pinPollTimer = null;
    }
    const session: PendingPinSession = {
      id: pin.id,
      code: pin.code,
      authUrl: this.appClient.authUrl(pin),
      createdAt: new Date().toISOString(),
      status: 'waiting',
    };
    this.pendingPin = session;

    const startedAt = Date.now();
    // Stops this session's own timer only, never one belonging to a newer session.
    const stopPolling = () => {
      clearInterval(timer);
      if (this.pinPollTimer === timer) this.pinPollTimer = null;
    };
    const timer: NodeJS.Timeout = setInterval(async () => {
      if (this.pendingPin !== session) {
        stopPolling();
        return;
      }
      if (Date.now() - startedAt > 5 * 60 * 1000) {
        session.status = 'expired';
        session.error = 'Authorisation timed out; please start again';
        stopPolling();
        return;
      }
      try {
        const checked = await this.appClient.checkPin(pin.id, pin.code);
        // Unclaimed or superseded while waiting on plex.tv.
        if (this.pendingPin !== session) return;
        if (checked.authToken) {
          stopPolling();
          session.status = 'claiming';
          const claimToken = await this.appClient.getClaimToken(checked.authToken);
          await this.claim(claimToken, generation);
          session.status = 'claimed';
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('HTTP 404')) {
          session.status = 'expired';
          session.error = 'PIN has expired';
        } else {
          session.status = 'error';
          session.error = redactText(msg);
        }
        stopPolling();
      }
    }, 2000);
    this.pinPollTimer = timer;
    timer.unref?.();

    return { ...session };
  }

  private async activateAfterClaim(forceCertificate = false): Promise<void> {
    if (!this.config.enablePlexTv) return;
    const generation = this.claimGeneration;
    await this.publishNow();
    await this.syncSharedTokens();
    if (generation !== this.claimGeneration) return;
    this.presence.start();
    const tok = this.store.getState().plexToken;
    if (tok) {
      // Request plex.direct cert in background so claim returns fast
      this.inBackground(this.certManager.ensureCertificate(tok, forceCertificate));
    }
  }

  /** Publishing on request: unlike publishNow(), says so when nothing can be published. */
  async republish(): Promise<void> {
    this.assertEnabled();
    if (!this.isClaimed()) throw new NotClaimedError();
    await this.publishNow();
  }

  async publishNow(): Promise<void> {
    const st = this.store.getState();
    if (!this.config.enablePlexTv || !st.claimed || !st.plexToken) return;

    const ips = detectLanIPs(this.config.advertiseIp);
    const port = this.config.advertisePort || this.config.plexPort;
    const uris = ips.map((ip) => `http://${ip}:${port}`);
    const hasCert = Boolean(this.certManager.loadStoredCert()?.hash);

    try {
      await this.serverClient.publishConnections(st.plexToken, uris, {
        httpsEnabled: hasCert,
        httpsRequired: false,
        dnsRebindingProtection: false,
        natLoopbackSupported: false,
      });
      // Unclaimed while publishing: do not carry on with the old account's token.
      if (this.store.getState().plexToken !== st.plexToken) return;
      this.publishedUris = uris;
      this.lastPublishAt = new Date().toISOString();
      this.lastPublishError = undefined;
      log.info('Published server connections to plex.tv', { uris, httpsEnabled: hasCert });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastPublishError = redactText(msg);
      log.warn('Failed to publish connections to plex.tv', { err: msg });
    }

    // Register server metadata and libraries via servers.xml (exact PMS MediaContainer format)
    try {
      const libraries = this.store.getSections().map((s) => ({
        key: s.sectionId,
        type: s.type,
        title: s.title,
        uuid: s.uuid,
      }));
      await this.serverClient.registerServer(st.plexToken, {
        name: this.config.plexServerName,
        port,
        privateAddress: ips[0] ?? '127.0.0.1',
        privatePort: this.config.plexPort,
        version: this.config.serverVersion,
        localAddresses: ips,
        mappingState: 'unknown',
        libraries,
      });
      log.info('Registered server via servers.xml', { libraries: libraries.length });
    } catch (err) {
      log.warn('servers.xml registration failed (non-fatal)', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Replaces the stored access list with plex.tv's. Only one request runs at a time, so that an older
   * answer can never overwrite a newer one. A call made while one is running may be about a change
   * that request is too early to see, so it shares a single further run.
   */
  syncSharedTokens(): Promise<void> {
    if (this.queuedSync) return this.queuedSync;
    if (!this.activeSync) return this.startSync();
    this.queuedSync = this.activeSync
      .catch(() => {})
      .then(() => {
        this.queuedSync = null;
        return this.startSync();
      });
    return this.queuedSync;
  }

  private startSync(): Promise<void> {
    const run: Promise<void> = this.fetchSharedTokens().finally(() => {
      if (this.activeSync === run) this.activeSync = null;
    });
    this.activeSync = run;
    return run;
  }

  private async fetchSharedTokens(): Promise<void> {
    const st = this.store.getState();
    if (!this.config.enablePlexTv || !st.claimed || !st.plexToken) return;
    let tokens: string[];
    try {
      tokens = await this.serverClient.getAccessTokens(st.plexToken);
    } catch (err) {
      log.warn('Failed to sync the shared access list; keeping the stored one', {
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    // Unclaimed while fetching: the old account's tokens must not come back.
    if (this.store.getState().plexToken !== st.plexToken) return;
    this.store.updateState({ sharedTokens: tokens });
    log.debug('Synced shared access tokens', { count: tokens.length });
  }

  /**
   * Asks plex.tv again about owner tokens not confirmed for a day, one at a time, and forgets those it
   * definitely no longer accepts as the owner's.
   */
  reverifyOwnerTokens(): Promise<void> {
    this.activeRecheck ??= this.recheckDueTokens().finally(() => {
      this.activeRecheck = null;
    });
    return this.activeRecheck;
  }

  private async recheckDueTokens(): Promise<void> {
    const st = this.store.getState();
    if (!this.config.enablePlexTv || !st.claimed || !st.plexToken || !st.ownerId) return;
    const generation = this.claimGeneration;
    const now = Date.now();
    const failedAt = (token: string) => this.recheckFailures.get(token) ?? 0;
    const due = st.ownerTokens
      // A time in the future means the clock has been moved back, so it cannot be relied on.
      .filter((o) => o.verifiedAt > now || now - o.verifiedAt >= OWNER_RECHECK_AFTER_MS)
      .filter((o) => o.token !== st.plexToken)
      // Those which got no answer go to the back, so that they cannot hold up the rest.
      .sort((a, b) => failedAt(a.token) - failedAt(b.token) || a.verifiedAt - b.verifiedAt)
      .slice(0, OWNER_RECHECKS_PER_CYCLE);

    for (const { token } of due) {
      const { verdict } = await askTokenOwner(token, this.serverClient, this.store);
      if (generation !== this.claimGeneration) return;
      if (verdict === 'unverified') {
        // plex.tv is unreachable, failing or limiting us: keep the token and leave the rest for later.
        this.recheckFailures.set(token, Date.now());
        log.warn('Could not re-check an owner device token with plex.tv; keeping it and trying again later');
        return;
      }
      this.recheckFailures.delete(token);
      // Read after waiting: other tokens may have been added meanwhile.
      const current = this.store.getState().ownerTokens;
      if (verdict === 'owner') {
        this.store.updateState({
          ownerTokens: current.map((o) => (o.token === token ? { token, verifiedAt: Date.now() } : o)),
        });
      } else {
        this.store.updateState({ ownerTokens: current.filter((o) => o.token !== token) });
        log.info('Removed an owner device token which plex.tv no longer accepts as the owner');
      }
    }
  }

  async refreshCertificate(force = true): Promise<boolean> {
    this.assertEnabled();
    const st = this.store.getState();
    if (!st.claimed || !st.plexToken) {
      throw new Error('The server has not been claimed with a Plex account yet');
    }
    return this.certManager.ensureCertificate(st.plexToken, force);
  }
}
