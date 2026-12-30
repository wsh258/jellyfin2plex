import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { createLogger } from '../logger.js';
import { generateSelfSignedCert } from '../plextv/csr.js';

const log = createLogger('dual-server');

export interface DualServerOptions {
  handler: http.RequestListener;
  certPem?: string;
  keyPem?: string;
  fallbackCommonName?: string;
  /** How long a new connection may stay silent before it is dropped. */
  firstByteTimeoutMs?: number;
}

const FIRST_BYTE_TIMEOUT_MS = 15_000;

/**
 * Single-port HTTP + HTTPS server using TLS ClientHello peeking (first byte 0x16),
 * mirroring how Plex Media Server serves both http:// and https://*.plex.direct on port 32400.
 */
export class DualServer {
  private readonly httpServer: http.Server;
  private readonly tlsServer: https.Server;
  private readonly netServer: net.Server;
  private currentCertPem: string;
  private currentKeyPem: string;
  private isSelfSigned = true;
  private boundPort = 0;

  constructor(options: DualServerOptions) {
    if (options.certPem && options.keyPem) {
      this.currentCertPem = options.certPem;
      this.currentKeyPem = options.keyPem;
      this.isSelfSigned = false;
    } else {
      const self = generateSelfSignedCert(options.fallbackCommonName ?? 'jellyfin2plex.local');
      this.currentCertPem = self.certPem;
      this.currentKeyPem = self.keyPem;
      this.isSelfSigned = true;
    }

    this.httpServer = http.createServer(options.handler);
    this.httpServer.keepAliveTimeout = 65_000;
    this.httpServer.headersTimeout = 66_000;

    this.tlsServer = https.createServer(
      {
        key: this.currentKeyPem,
        cert: this.currentCertPem,
        minVersion: 'TLSv1.2',
      },
      options.handler,
    );
    this.tlsServer.keepAliveTimeout = 65_000;
    this.tlsServer.headersTimeout = 66_000;

    // No 'clientError' listener: Node's default answers unparsable requests with 400, then closes.
    this.tlsServer.on('tlsClientError', (err, socket) => {
      log.debug('TLS client error', { err: err.message });
      if (!socket.destroyed) socket.destroy();
    });

    const firstByteTimeoutMs = options.firstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS;
    this.netServer = net.createServer((socket) => {
      socket.on('error', () => {
        if (!socket.destroyed) socket.destroy();
      });

      // A plain timer, cleared on the first byte, so that nothing carries over to the HTTP/TLS server.
      const firstByteTimer = setTimeout(() => socket.destroy(), firstByteTimeoutMs);
      socket.once('close', () => clearTimeout(firstByteTimer));

      const onFirstChunk = (chunk: Buffer) => {
        clearTimeout(firstByteTimer);
        if (chunk.length === 0) {
          socket.destroy();
          return;
        }
        socket.pause();
        socket.unshift(chunk);
        if (chunk[0] === 0x16) {
          this.tlsServer.emit('connection', socket);
        } else {
          this.httpServer.emit('connection', socket);
        }
        process.nextTick(() => {
          if (!socket.destroyed) socket.resume();
        });
      };

      socket.once('data', onFirstChunk);
    });
    // An unheard 'error' after startup (e.g. a failed accept) would end the process.
    this.netServer.on('error', (err) => log.error('Server error', { err: err.message }));
  }

  updateCert(certPem: string, keyPem: string, isSelfSigned = false): void {
    const ctx = tls.createSecureContext({
      cert: certPem,
      key: keyPem,
      minVersion: 'TLSv1.2',
    });
    // Node's tls.Server / https.Server supports setSecureContext for zero-downtime hot reload.
    this.tlsServer.setSecureContext({
      cert: certPem,
      key: keyPem,
      minVersion: 'TLSv1.2',
    });
    // Touch ctx so invalid PEM throws before updating stored state.
    void ctx;
    this.currentCertPem = certPem;
    this.currentKeyPem = keyPem;
    this.isSelfSigned = isSelfSigned;
    log.info('TLS certificate hot-reloaded', { selfSigned: isSelfSigned });
  }

  hasRealCert(): boolean {
    return !this.isSelfSigned;
  }

  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.netServer.once('error', reject);
      this.netServer.listen(port, host, () => {
        this.netServer.removeListener('error', reject);
        const addr = this.netServer.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve(this.boundPort);
      });
    });
  }

  getPort(): number {
    return this.boundPort;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.httpServer.closeAllConnections?.();
      this.tlsServer.closeAllConnections?.();
      this.netServer.close(() => {
        resolve();
      });
    });
  }
}
