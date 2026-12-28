import crypto from 'node:crypto';
import { createLogger, redactText } from '../logger.js';
import type { Store } from '../store.js';
import { PlexTvClient, PlexTvError } from './client.js';
import { derToPem, generatePlexDirectCsr } from './csr.js';

const log = createLogger('plextv-cert');

const CSR_BACKOFF_MS = 24 * 60 * 60 * 1000; // 24 hours backoff after failed CSR upload (plex.tv rate limits)
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000; // Renew when < 30 days left
const POLL_INTERVAL_MS = 3000;
const DOWNLOAD_TIMEOUT_MS = 90_000;

function extractCertChainPem(buf: Buffer): string | null {
  const text = buf.toString('utf8');
  if (text.includes('-----BEGIN CERTIFICATE-----')) {
    const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (blocks && blocks.length > 0) {
      return blocks.join('\n') + '\n';
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { cert?: string; certificate?: string; chain?: string };
      const cand = parsed.cert || parsed.certificate || parsed.chain;
      if (cand && cand.includes('BEGIN CERTIFICATE')) {
        return cand.endsWith('\n') ? cand : cand + '\n';
      }
    } catch {
      return null;
    }
  }
  if (buf.length > 100 && buf[0] === 0x30) {
    return derToPem('CERTIFICATE', buf);
  }
  return null;
}

function getLeafCertInfo(certPem: string): { cert: crypto.X509Certificate; hash?: string; notAfter: Date } {
  const blocks = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks || blocks.length === 0) {
    throw new Error('No PEM certificate block found');
  }
  const cert = new crypto.X509Certificate(blocks[0]);
  const subjectMatch = `${cert.subject}\n${cert.subjectAltName ?? ''}`.match(/\*\.([0-9a-z]+)\.plex\.direct/i);
  return {
    cert,
    hash: subjectMatch ? subjectMatch[1].toLowerCase() : undefined,
    notAfter: new Date(cert.validTo),
  };
}

function publicKeysEqual(cert: crypto.X509Certificate, privateKeyPem: string): boolean {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  const pubFromPriv = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'der' });
  const pubFromCert = cert.publicKey.export({ type: 'spki', format: 'der' });
  return pubFromPriv.equals(pubFromCert);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
    if (signal) {
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

export interface CertManagerOptions {
  store: Store;
  client: PlexTvClient;
  onCertUpdated: (certPem: string, keyPem: string, hash: string) => void;
}

export class CertManager {
  private readonly store: Store;
  private readonly client: PlexTvClient;
  private readonly onCertUpdated: (certPem: string, keyPem: string, hash: string) => void;
  private inFlight: Promise<boolean> | null = null;

  constructor(options: CertManagerOptions) {
    this.store = options.store;
    this.client = options.client;
    this.onCertUpdated = options.onCertUpdated;
  }

  /**
   * Loads an existing valid plex.direct cert from disk if available.
   */
  loadStoredCert(): { certPem: string; keyPem: string; hash?: string; notAfter?: Date } | null {
    const stored = this.store.loadCert();
    if (!stored) return null;
    try {
      const info = getLeafCertInfo(stored.certPem);
      if (!publicKeysEqual(info.cert, stored.keyPem)) {
        log.warn('Stored certificate does not match stored private key');
        return null;
      }
      if (info.hash && !this.store.getState().certHash) {
        this.store.updateState({
          certHash: info.hash,
          certSubject: `*.${info.hash}.plex.direct`,
          certNotAfter: info.notAfter.toISOString(),
        });
      }
      return {
        certPem: stored.certPem,
        keyPem: stored.keyPem,
        hash: info.hash,
        notAfter: info.notAfter,
      };
    } catch (err) {
      log.warn('Failed to parse stored certificate', { err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  needsRenewal(): boolean {
    const stored = this.loadStoredCert();
    if (!stored || !stored.notAfter) return true;
    return stored.notAfter.getTime() - Date.now() < RENEW_BEFORE_MS;
  }

  canAttemptCsr(force = false): boolean {
    if (force) return true;
    const last = this.store.getState().lastCsrAttemptAt;
    if (!last) return true;
    const lastMs = Date.parse(last);
    if (!Number.isFinite(lastMs)) return true;
    return Date.now() - lastMs >= CSR_BACKOFF_MS;
  }

  async ensureCertificate(serverToken: string, force = false): Promise<boolean> {
    if (!this.needsRenewal() && !force) {
      return true;
    }
    if (!this.canAttemptCsr(force)) {
      log.debug('Skipping plex.direct CSR attempt due to 24h rate-limit backoff');
      return false;
    }
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.requestNewCertificate(serverToken).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async requestNewCertificate(serverToken: string): Promise<boolean> {
    const existing = this.loadStoredCert();
    const reason: 'missing' | 'expiring' = existing ? 'expiring' : 'missing';
    const invalidIn = existing?.notAfter
      ? Math.floor((existing.notAfter.getTime() - Date.now()) / 1000)
      : 0;

    this.store.updateState({
      lastCsrAttemptAt: new Date().toISOString(),
      lastCsrError: undefined,
    });

    try {
      log.info('Requesting plex.direct certificate subject...');
      const subject = await this.client.getCertificateSubject(serverToken);
      log.info('Got plex.direct certificate subject', { commonName: subject.commonName });

      const { csrPem, keyPem } = generatePlexDirectCsr(subject.commonName, subject.rawSubject);
      log.info('Uploading plex.direct CSR...', { reason, invalidIn });
      await this.client.uploadCertificateCsr(serverToken, csrPem, reason, invalidIn);

      const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        const dl = await this.client.downloadCertificate(serverToken);
        if (dl.status === 202) {
          log.debug('plex.direct certificate still pending (202)...');
          continue;
        }
        const certPem = extractCertChainPem(dl.buffer);
        if (!certPem) {
          continue;
        }
        const info = getLeafCertInfo(certPem);
        if (!publicKeysEqual(info.cert, keyPem)) {
          throw new Error('Issued certificate does not match generated private key');
        }
        const hash = info.hash ?? subject.hash;
        this.store.saveCert(certPem, keyPem);
        this.store.updateState({
          certHash: hash,
          certSubject: `*.${hash}.plex.direct`,
          certUpdatedAt: new Date().toISOString(),
          certNotAfter: info.notAfter.toISOString(),
          lastCsrError: undefined,
        });
        log.info('Issued and saved plex.direct certificate', {
          subject: `*.${hash}.plex.direct`,
          notAfter: info.notAfter.toISOString(),
        });
        this.onCertUpdated(certPem, keyPem, hash);
        return true;
      }

      throw new Error(`plex.direct certificate was not ready within ${DOWNLOAD_TIMEOUT_MS / 1000}s`);
    } catch (err) {
      const msg = redactText(
        err instanceof PlexTvError
          ? `${err.message} (${err.body})`
          : err instanceof Error
            ? err.message
            : String(err),
      );
      log.warn('Failed to acquire plex.direct certificate', { err: msg });
      this.store.updateState({ lastCsrError: msg });
      return false;
    }
  }
}
