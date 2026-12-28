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
  /** How long a new connection has to finish its TLS handshake and first request headers. */
  headersTimeoutMs?: number;
  /** How long a request body may take to arrive after its headers. */
  requestTimeoutMs?: number;
  /** How long an idle keep-alive connection is kept. */
  keepAliveTimeoutMs?: number;
  maxConnections?: number;
}

const FIRST_BYTE_TIMEOUT_MS = 15_000;
const HEADERS_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 65_000;
// Room for dozens of clients holding ten to twenty connections each (artwork is fetched in parallel),
// while leaving descriptors for upstream requests where the limit is 1024.
const MAX_CONNECTIONS = 512;
const DROP_WARN_INTERVAL_MS = 60_000;

interface Connection {
  socket: net.Socket;
  /** Requests whose response is not finished. */
  activeRequests: number;
  /** Runs only while no response is in progress: the next request's headers must arrive before it. */
  headersDeadline?: NodeJS.Timeout;
  bodyDeadlines: Set<NodeJS.Timeout>;
}

/** The same for an accepted socket and for the TLS socket wrapped around it. */
const connectionKey = (socket: net.Socket) => `${socket.remoteAddress} ${socket.remotePort} ${socket.localAddress}`;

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
  private readonly connections = new Map<string, Connection>();
  private readonly headersTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly keepAliveTimeoutMs: number;
  private lastDropWarnAt = 0;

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

    this.headersTimeoutMs = options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.keepAliveTimeoutMs = options.keepAliveTimeoutMs ?? KEEP_ALIVE_TIMEOUT_MS;
    const handler: http.RequestListener = (req, res) => {
      this.trackRequest(req, res);
      options.handler(req, res);
    };

    // These servers never listen, so Node never enforces their headersTimeout or requestTimeout; the
    // deadlines are kept here instead. Node's keepAliveTimeout is a socket timeout and does work.
    this.httpServer = http.createServer(handler);
    this.httpServer.keepAliveTimeout = this.keepAliveTimeoutMs;

    this.tlsServer = https.createServer(
      {
        key: this.currentKeyPem,
        cert: this.currentCertPem,
        minVersion: 'TLSv1.2',
      },
      handler,
    );
    this.tlsServer.keepAliveTimeout = this.keepAliveTimeoutMs;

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

      if (socket.remoteAddress === undefined) {
        socket.destroy(); // Already reset by the client.
        return;
      }
      const key = connectionKey(socket);
      const connection: Connection = { socket, activeRequests: 0, bodyDeadlines: new Set() };
      this.connections.set(key, connection);
      // A deadline, not an inactivity timeout: covers the ClientHello, the handshake and the headers.
      this.expectHeaders(connection, this.headersTimeoutMs);
      socket.once('close', () => {
        clearTimeout(connection.headersDeadline);
        for (const timer of connection.bodyDeadlines) clearTimeout(timer);
        if (this.connections.get(key) === connection) this.connections.delete(key);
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
    this.netServer.maxConnections = options.maxConnections ?? MAX_CONNECTIONS;
    this.netServer.on('drop', () => {
      if (Date.now() - this.lastDropWarnAt < DROP_WARN_INTERVAL_MS) return;
      this.lastDropWarnAt = Date.now();
      log.warn('Refused a connection: too many are open', { max: this.netServer.maxConnections });
    });
    // An unheard 'error' after startup (e.g. a failed accept) would end the process.
    this.netServer.on('error', (err) => log.error('Server error', { err: err.message }));
  }

  private expectHeaders(connection: Connection, timeoutMs: number): void {
    clearTimeout(connection.headersDeadline);
    connection.headersDeadline = setTimeout(() => connection.socket.destroy(), timeoutMs);
  }

  /** Lifts the headers deadline while a response is in progress, however long that takes. */
  private trackRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const connection = this.connections.get(connectionKey(req.socket));
    if (!connection) return;
    connection.activeRequests++;
    clearTimeout(connection.headersDeadline);
    res.once('close', () => {
      connection.activeRequests--;
      if (connection.activeRequests > 0 || connection.socket.destroyed) return;
      // Node closes a silent connection after keepAliveTimeout. This also bounds one which keeps
      // sending: when its next request starts cannot be seen, so both timeouts are allowed.
      this.expectHeaders(connection, this.keepAliveTimeoutMs + this.headersTimeoutMs);
    });
    // The parser has finished a request without a body by the next tick.
    process.nextTick(() => {
      if (req.complete || connection.socket.destroyed) return;
      const timer = setTimeout(() => {
        connection.bodyDeadlines.delete(timer);
        if (!req.complete) connection.socket.destroy();
      }, this.requestTimeoutMs);
      connection.bodyDeadlines.add(timer);
    });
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

  /** Stops accepting and cuts every connection, whatever it is doing. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      this.netServer.close(() => {
        resolve();
      });
      // The HTTP and TLS servers do not track connections they did not accept themselves.
      for (const { socket } of this.connections.values()) socket.destroy();
    });
  }
}
