import type { IncomingMessage } from 'node:http';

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
