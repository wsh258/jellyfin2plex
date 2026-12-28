import type { IncomingMessage, ServerResponse } from 'node:http';

/** Request targets are parsed against this, never against the client-supplied Host header. */
const PARSE_BASE = 'http://localhost';

/** Input from the client that cannot be interpreted; answered with 400. */
export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new BadRequestError('Malformed percent-encoding');
  }
}

function isValidHost(host: string): boolean {
  if (!host || /[\s/\\?#@]/.test(host)) return false;
  try {
    new URL(`http://${host}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates the Host header and request target, and returns the target's path and query as a URL.
 * Only `pathname`, `search` and `searchParams` of the result are meaningful.
 */
export function parseRequestUrl(req: IncomingMessage): URL {
  const host = req.headers.host;
  if (host !== undefined && !isValidHost(host)) throw new BadRequestError('Malformed Host header');

  let target = req.url ?? '/';
  if (target === '*' && req.method === 'OPTIONS') target = '/';

  let url: URL;
  try {
    if (/^https?:\/\//i.test(target)) {
      // Absolute-form: keep the path and query, discard the authority.
      const absolute = new URL(target);
      target = `${absolute.pathname}${absolute.search}`;
    }
    if (!target.startsWith('/')) throw new BadRequestError('Malformed request target');
    // Concatenated rather than resolved, so that `//name/path` stays a path and names no authority.
    url = new URL(`${PARSE_BASE}${target}`);
  } catch {
    throw new BadRequestError('Malformed request target');
  }
  safeDecodeURIComponent(`${url.pathname}${url.search}`);
  return url;
}

/** Answers a failed request: with the given status if still possible, otherwise by dropping the connection. */
export function answerFailure(res: ServerResponse, statusCode: 400 | 500): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy();
    return;
  }
  // A handler may have set the length of the body it never sent.
  res.removeHeader('Content-Length');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(statusCode === 400 ? 'Bad Request' : 'Internal Server Error');
}
