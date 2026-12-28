import type { IncomingMessage } from 'node:http';
import net from 'node:net';

/** True when the request carries no Origin header, or one naming the same host as the Host header. */
export function isSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const from = new URL(origin);
    // Parsed with the Origin's scheme so that default ports and letter case normalise alike.
    return from.host === new URL(`${from.protocol}//${req.headers.host ?? ''}`).host;
  } catch {
    return false;
  }
}

const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.home.arpa', '.localhost', '.plex.direct'];

/**
 * True when the Host header names this server in a way DNS rebinding cannot forge: an IP address, a name
 * which only the local network resolves, or a plex.direct name. A page on a public name pointed at this
 * server is otherwise same-origin with it. HTTP/1.0 clients may send no Host; browsers always do.
 */
export function hasUnforgeableHost(req: IncomingMessage): boolean {
  const header = req.headers.host;
  if (header === undefined) return true;
  const v6 = /^\[([^\]]*)\](?::\d*)?$/.exec(header);
  if (v6) return net.isIPv6(v6[1]);
  const name = header.replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase();
  if (!name || name.includes(':')) return false;
  return net.isIPv4(name) || !name.includes('.') || LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * True unless the request could come from a website using a visitor's browser to reach this server. Only
 * such requests may be let in on the strength of their LAN address, without a token.
 */
export function mayTrustLanAddress(req: IncomingMessage): boolean {
  const ownOrigin = req.headers.origin === 'https://app.plex.tv' || isSameOrigin(req);
  return ownOrigin && hasUnforgeableHost(req);
}
