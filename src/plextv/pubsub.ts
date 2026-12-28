import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { createLogger, redactText } from '../logger.js';
import { PlexTvDisabledError, type PlexTvClient } from './client.js';

const log = createLogger('plextv-pubsub');

export const PUBSUB_TLS_NAME = 'pubsub.plex.tv';
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export interface PubsubStatus {
  connected: boolean;
  host?: string;
  since?: string;
  lastError?: string;
  lastMessage?: string;
}

export interface PubsubOptions {
  client: PlexTvClient;
  /** False while ENABLE_PLEX_TV is off: no connection may then be made. */
  isEnabled: () => boolean;
  getCredentials: () => { ownerId?: number; machineId: string; token?: string; ok: boolean };
  onCommand?: (command: string, raw: string) => void;
}

/**
 * Keeps a Server-Sent-Events connection open to Plex's pubsub service so official apps
 * (including PS5) see the server as online (presence=true in /api/v2/resources).
 *
 * Crucial detail from Ether: *.plex.bz pubsub hosts present a *.plex.tv certificate,
 * so TLS SNI/servername MUST be set to "pubsub.plex.tv".
 */
export class PubsubPresence {
  private readonly options: PubsubOptions;
  private status: PubsubStatus = { connected: false };
  private stopped = true;
  private currentReq: ClientRequest | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private hostIndex = 0;
  private hosts: string[] = [];
  private backoffMs = MIN_BACKOFF_MS;
  /** Bumped by stop(), so that a connection attempt from before a restart is abandoned. */
  private epoch = 0;

  constructor(options: PubsubOptions) {
    this.options = options;
  }

  getStatus(): PubsubStatus {
    return { ...this.status };
  }

  start(): void {
    if (!this.stopped || !this.options.isEnabled()) return;
    this.stopped = false;
    this.backoffMs = MIN_BACKOFF_MS;
    this.scheduleConnect(100);
  }

  stop(): void {
    this.stopped = true;
    this.epoch++;
    this.clearTimers();
    if (this.currentReq) {
      this.currentReq.destroy();
      this.currentReq = null;
    }
    // The next start may be for another account: keep nothing from this one.
    this.hosts = [];
    this.hostIndex = 0;
    this.status = { connected: false };
  }

  private clearTimers(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleConnect(delayMs: number): void {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connectOnce();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private resetIdleTimer(res: IncomingMessage): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      log.warn('PubSub stream idle timeout, reconnecting');
      res.destroy();
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private assertEnabled(): void {
    if (!this.options.isEnabled()) throw new PlexTvDisabledError();
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    const epoch = this.epoch;
    const creds = this.options.getCredentials();
    if (!creds.ok || !creds.ownerId || !creds.token) {
      this.status.connected = false;
      this.scheduleConnect(15_000);
      return;
    }

    try {
      this.assertEnabled();
      if (this.hosts.length === 0) {
        const hosts = await this.options.client.getPubsubServers(creds.token);
        if (epoch !== this.epoch) return;
        this.hosts = hosts;
        this.hostIndex = 0;
      }
      // Last check before the stream below is opened.
      this.assertEnabled();
    } catch (err) {
      if (epoch !== this.epoch) return;
      if (err instanceof PlexTvDisabledError) {
        this.status = { connected: false };
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.status = { connected: false, lastError: redactText(msg) };
      log.warn('Failed to list pubsub servers', { err: msg });
      this.scheduleNextRetry();
      return;
    }

    const host = this.hosts[this.hostIndex % this.hosts.length];
    const path = `/sub/eventsource/${creds.ownerId}/${encodeURIComponent(creds.machineId)}?X-Plex-Token=${encodeURIComponent(creds.token)}`;

    log.info('Connecting to Plex PubSub presence stream', { host });

    const req = https.request(
      {
        hostname: host,
        port: 443,
        path,
        method: 'GET',
        servername: PUBSUB_TLS_NAME,
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          'X-Plex-Client-Identifier': creds.machineId,
          'X-Plex-Product': 'Plex Media Server',
        },
      },
      (res) => {
        // Events from a request dropped by stop() must not disturb its replacement.
        if (epoch !== this.epoch) {
          res.destroy();
          return;
        }
        if (res.statusCode !== 200) {
          const msg = `PubSub HTTP ${res.statusCode ?? 'unknown'} from ${host}`;
          log.warn(msg);
          this.status = { connected: false, host, lastError: redactText(msg) };
          res.resume();
          this.hostIndex = (this.hostIndex + 1) % Math.max(1, this.hosts.length);
          this.scheduleNextRetry();
          return;
        }

        this.backoffMs = MIN_BACKOFF_MS;
        this.status = {
          connected: true,
          host,
          since: new Date().toISOString(),
          lastError: undefined,
          lastMessage: this.status.lastMessage,
        };
        log.info('Plex PubSub presence connected', { host });
        this.resetIdleTimer(res);

        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          this.resetIdleTimer(res);
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(':')) continue;
            if (trimmed.startsWith('data:')) {
              const payload = trimmed.slice(5).trim();
              this.status.lastMessage = payload.slice(0, 200);
              const cmdMatch = payload.match(/command="([^"]+)"/i);
              if (cmdMatch) {
                log.debug('PubSub command received', { command: cmdMatch[1] });
                this.options.onCommand?.(cmdMatch[1], payload);
              }
            }
          }
        });

        res.on('end', () => {
          if (epoch !== this.epoch) return;
          this.clearTimers();
          this.currentReq = null;
          this.status.connected = false;
          if (!this.stopped) {
            log.info('PubSub stream ended, reconnecting');
            this.scheduleNextRetry();
          }
        });

        res.on('error', (err) => {
          if (epoch !== this.epoch) return;
          this.clearTimers();
          this.currentReq = null;
          this.status.connected = false;
          this.status.lastError = redactText(err.message);
          if (!this.stopped) {
            this.hostIndex = (this.hostIndex + 1) % Math.max(1, this.hosts.length);
            this.scheduleNextRetry();
          }
        });
      },
    );

    req.on('error', (err) => {
      if (epoch !== this.epoch) return;
      this.clearTimers();
      this.currentReq = null;
      this.status.connected = false;
      this.status.lastError = redactText(err.message);
      log.warn('PubSub connection error', { host, err: err.message });
      if (!this.stopped) {
        this.hostIndex = (this.hostIndex + 1) % Math.max(1, this.hosts.length);
        this.scheduleNextRetry();
      }
    });

    this.currentReq = req;
    req.end();
  }

  private scheduleNextRetry(): void {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.scheduleConnect(delay);
  }
}
