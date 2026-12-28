import dgram from 'node:dgram';
import { isPrivateIp } from '../config.js';
import { createLogger } from '../logger.js';

const log = createLogger('gdm');

const GDM_MULTICAST_ADDR = '239.0.0.250';
const GDM_PORT = 32414;

export interface GdmOptions {
  name: string;
  port: number;
  machineIdentifier: string;
  version: string;
}

/**
 * Plex GDM (Good Day Mate) LAN discovery responder on UDP 239.0.0.250:32414.
 */
export class GdmResponder {
  private readonly options: GdmOptions;
  private socket: dgram.Socket | null = null;
  private active = false;

  constructor(options: GdmOptions) {
    this.options = options;
  }

  isActive(): boolean {
    return this.active;
  }

  start(): void {
    if (this.socket) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    sock.on('error', (err) => {
      log.warn('GDM socket error (LAN discovery disabled)', { err: err.message });
      this.active = false;
    });

    sock.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!text.startsWith('M-SEARCH * HTTP/1.')) return;
      // Discovery is for the LAN. The reply is many times larger than the request, and the source address
      // of a datagram can be forged, so answering anybody would let it be aimed at a third party.
      if (!isPrivateIp(rinfo.address)) return;
      const updatedAt = Math.floor(Date.now() / 1000);
      const reply = [
        'HTTP/1.0 200 OK',
        'Content-Type: plex/media-server',
        `Host: ${GDM_MULTICAST_ADDR}`,
        `Name: ${this.options.name}`,
        `Port: ${this.options.port}`,
        `Resource-Identifier: ${this.options.machineIdentifier}`,
        `Updated-At: ${updatedAt}`,
        `Version: ${this.options.version}`,
        '',
        '',
      ].join('\r\n');
      const buf = Buffer.from(reply, 'utf8');
      const onSendError = (err: Error | null) => {
        if (err) {
          log.debug('Failed to send GDM reply', { to: rinfo.address, err: err.message });
        }
      };
      try {
        // Throws synchronously for a datagram claiming source port 0.
        sock.send(buf, rinfo.port, rinfo.address, onSendError);
      } catch (err) {
        onSendError(err as Error);
      }
    });

    sock.bind(GDM_PORT, '0.0.0.0', () => {
      try {
        sock.setBroadcast(true);
        sock.addMembership(GDM_MULTICAST_ADDR);
        this.active = true;
        log.info('GDM LAN discovery listening', { multicast: `${GDM_MULTICAST_ADDR}:${GDM_PORT}`, port: this.options.port });
      } catch (err) {
        this.active = true; // still responds to unicast/broadcast M-SEARCH
        log.warn('GDM multicast membership failed (broadcast still active)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    });

    this.socket = sock;
  }

  stop(): void {
    this.active = false;
    if (!this.socket) return;
    try {
      this.socket.close();
    } catch {
      // ignore
    }
    this.socket = null;
  }
}
