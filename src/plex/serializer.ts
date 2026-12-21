import type { IncomingMessage, ServerResponse } from 'node:http';

export type PlexFormat = 'xml' | 'json';

export interface PlexNode {
  /** XML element name override (e.g. Video, Directory, Hub, Media, Part, Stream). */
  _tag?: string;
  /** Child elements (rendered as child tags in XML, and arrays/objects in JSON). */
  [key: string]: unknown;
}

export interface MediaContainer extends PlexNode {
  size?: number;
}

export function detectPlexFormat(req: IncomingMessage): PlexFormat {
  const accept = (req.headers.accept ?? '').toLowerCase();
  if (accept.includes('application/json')) return 'json';
  const url = req.url ?? '';
  if (url.includes('X-Plex-Format=json')) return 'json';
  return 'xml';
}

export function setPlexCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', String(origin));
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  const requestedHeaders = req.headers['access-control-request-headers'];
  if (typeof requestedHeaders === 'string' && requestedHeaders.trim()) {
    res.setHeader('Access-Control-Allow-Headers', requestedHeaders.trim());
  } else {
    res.setHeader(
      'Access-Control-Allow-Headers',
      [
        'Accept',
        'Accept-Language',
        'Authorization',
        'Content-Type',
        'Range',
        'X-Plex-Client-Capabilities',
        'X-Plex-Client-Identifier',
        'X-Plex-Client-Profile-Extra',
        'X-Plex-Client-Profile-Name',
        'X-Plex-Container-Size',
        'X-Plex-Container-Start',
        'X-Plex-Device',
        'X-Plex-Device-Name',
        'X-Plex-Device-Pixel-Ratio',
        'X-Plex-Device-Screen-Resolution',
        'X-Plex-Device-Vendor',
        'X-Plex-Drm',
        'X-Plex-Features',
        'X-Plex-Http-Pipeline',
        'X-Plex-Language',
        'X-Plex-Marketplace',
        'X-Plex-Model',
        'X-Plex-Platform',
        'X-Plex-Platform-Version',
        'X-Plex-Pms-Api-Version',
        'X-Plex-Product',
        'X-Plex-Provides',
        'X-Plex-Restriction-Profile',
        'X-Plex-Session-Id',
        'X-Plex-Session-Identifier',
        'X-Plex-Sync-Version',
        'X-Plex-Text-Format',
        'X-Plex-Token',
        'X-Plex-Username',
        'X-Plex-Version',
      ].join(', '),
    );
  }
  res.setHeader('Access-Control-Max-Age', '1209600');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Accept-Ranges, Content-Length, Content-Range, Content-Type, Date, Location, X-Plex-Protocol, X-Plex-Container-Start, X-Plex-Container-Total-Size',
  );
  res.setHeader('X-Plex-Protocol', '1.0');
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isPrimitive(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function metadataXmlTag(item: PlexNode, defaultTag: string): string {
  if (typeof item._tag === 'string' && item._tag) return item._tag;
  if (defaultTag === 'Metadata') {
    const t = String(item.type ?? '');
    if (t === 'movie' || t === 'episode' || t === 'clip' || t === 'trailer') {
      return 'Video';
    }
    if (t === 'track') return 'Track';
    if (t === 'photo') return 'Photo';
    return 'Directory';
  }
  return defaultTag;
}

function serializeXmlElement(tag: string, node: PlexNode): string {
  const attrs: string[] = [];
  const children: string[] = [];

  for (const [key, val] of Object.entries(node)) {
    if (key.startsWith('_') || val === undefined || val === null) continue;
    if (isPrimitive(val)) {
      const rendered = typeof val === 'boolean' ? (val ? '1' : '0') : String(val);
      attrs.push(`${key}="${escapeXmlAttr(rendered)}"`);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object') {
          const itemNode = item as PlexNode;
          const childTag = metadataXmlTag(itemNode, key);
          children.push(serializeXmlElement(childTag, itemNode));
        }
      }
    } else if (typeof val === 'object') {
      const childNode = val as PlexNode;
      const childTag = metadataXmlTag(childNode, key);
      children.push(serializeXmlElement(childTag, childNode));
    }
  }

  const attrStr = attrs.length > 0 ? ' ' + attrs.join(' ') : '';
  if (children.length === 0) {
    return `<${tag}${attrStr} />`;
  }
  return `<${tag}${attrStr}>\n${children.join('\n')}\n</${tag}>`;
}

function stripInternalKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripInternalKeys);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.startsWith('_') || v === undefined || v === null) continue;
      out[k] = stripInternalKeys(v);
    }
    return out;
  }
  return value;
}

export function marshalPlex(container: MediaContainer, format: PlexFormat): string {
  const tag = typeof container._tag === 'string' && container._tag ? container._tag : 'MediaContainer';
  if (format === 'json') {
    return JSON.stringify({ [tag]: stripInternalKeys(container) }) + '\n';
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeXmlElement(tag, container)}\n`;
}

export function sendPlex(
  req: IncomingMessage,
  res: ServerResponse,
  container: MediaContainer,
  statusCode = 200,
): void {
  const format = detectPlexFormat(req);
  const body = marshalPlex(container, format);
  const buf = Buffer.from(body, 'utf8');
  res.statusCode = statusCode;
  res.setHeader(
    'Content-Type',
    format === 'json' ? 'application/json; charset=utf-8' : 'text/xml; charset=utf-8',
  );
  res.setHeader('Content-Length', buf.length);
  if (!res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', 'no-cache');
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

export function sendEmptyOk(req: IncomingMessage, res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader('Content-Length', '0');
  res.end();
}

export function sendHttpError(res: ServerResponse, statusCode: number, message?: string): void {
  const text = message ?? `${statusCode}`;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(text);
}
