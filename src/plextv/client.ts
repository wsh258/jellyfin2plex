import { PMS_DEFAULT_VERSION } from '../config.js';

export const PLEX_TV_BASE = 'https://plex.tv';
export const SERVERS_PLEX_TV_BASE = 'https://servers.plex.tv';
export const APP_PLEX_TV_AUTH = 'https://app.plex.tv/auth';

export interface PlexIdentity {
  product: string;
  version: string;
  clientIdentifier: string;
  deviceName: string;
  device: string;
  platform: string;
  platformVersion: string;
  provides?: string;
}

export interface PlexPin {
  id: number;
  code: string;
  clientIdentifier: string;
  authToken?: string;
  expiresIn?: number;
  expiresAt?: string;
}

export interface PlexAccount {
  id: number;
  uuid?: string;
  username: string;
  title?: string;
  friendlyName?: string;
  email?: string;
  thumb?: string;
  authToken?: string;
  home?: boolean;
  homeAdmin?: boolean;
}

export interface PublishFlags {
  httpsEnabled: boolean;
  httpsRequired: boolean;
  dnsRebindingProtection: boolean;
  natLoopbackSupported: boolean;
}

export interface ServerLibrarySection {
  key: number;
  type: string;
  title: string;
  uuid: string;
}

export interface ServerRegistration {
  name: string;
  port: number;
  privateAddress: string;
  privatePort: number;
  version: string;
  localAddresses: string[];
  mappingState: 'mapped' | 'unmapped' | 'unknown';
  owned?: boolean;
  libraries?: ServerLibrarySection[];
}

export function pmsRegistrationDate(nowMs = Date.now()): string {
  const micros = BigInt(Math.floor(nowMs)) * 1000n;
  let v = micros & ~0xfn;
  v ^= (v >> 3n) & 0x38n;
  v ^= (v >> 3n) & 0x7n;
  return v.toString();
}

export interface ResourceConnection {
  protocol: string;
  address: string;
  port: number;
  uri: string;
  local: boolean;
  relay: boolean;
  IPv6: boolean;
}

export interface PlexResource {
  name: string;
  clientIdentifier: string;
  provides: string;
  publicAddress?: string;
  owned: boolean;
  presence: boolean;
  connections: ResourceConnection[];
}

export interface CertificateSubject {
  commonName: string;
  hash: string;
  rawSubject?: Buffer;
}

export class PlexTvError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, message: string, body = '') {
    super(message);
    this.name = 'PlexTvError';
    this.status = status;
    this.body = body;
  }
}

/** Thrown instead of contacting plex.tv or Plex PubSub while ENABLE_PLEX_TV is off. */
export class PlexTvDisabledError extends Error {
  constructor() {
    super('plex.tv is disabled because ENABLE_PLEX_TV is off; set ENABLE_PLEX_TV=true and restart to use this');
    this.name = 'PlexTvDisabledError';
  }
}

export function buildServerIdentity(machineIdentifier: string, friendlyName: string, version = PMS_DEFAULT_VERSION): PlexIdentity {
  return {
    product: 'Plex Media Server',
    version,
    clientIdentifier: machineIdentifier,
    deviceName: friendlyName || 'Jellyfin2Plex',
    device: 'Linux',
    platform: 'Linux',
    platformVersion: process.arch,
    provides: 'server',
  };
}

export function buildAppIdentity(clientIdentifier: string, friendlyName: string): PlexIdentity {
  return {
    product: 'Jellyfin2Plex',
    version: '1.0.0',
    clientIdentifier,
    deviceName: `${friendlyName || 'Jellyfin2Plex'} Setup`,
    device: 'Web',
    platform: 'Web',
    platformVersion: process.platform,
  };
}

function xmlAttr(xml: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : undefined;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractAuthTokenFromBody(body: string): string | undefined {
  const elemMatch = body.match(/<authentication-token>\s*([^<\s]+)\s*<\/authentication-token>/i);
  if (elemMatch) return elemMatch[1];

  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        authToken?: string;
        authenticationToken?: string;
        user?: { authToken?: string };
      };
      return parsed.authToken || parsed.authenticationToken || parsed.user?.authToken || undefined;
    } catch {
      return undefined;
    }
  }
  return xmlAttr(body, 'authenticationToken') || xmlAttr(body, 'authToken');
}

function toBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v === '1' || v.toLowerCase() === 'true';
  return false;
}

// Attribute values may contain ">", so elements are matched with their quoted strings.
const XML_ATTRS = `(?:[^<>"']|"[^"]*"|'[^']*')*`;
const TOKEN_LIST_ROOT = new RegExp(`^<(MediaContainer|access_tokens)(?=[\\s/>])${XML_ATTRS}>`);
const TOKEN_ELEMENT = new RegExp(`<(?:access_token|token)(?=[\\s/>])${XML_ATTRS}>`, 'gi');

/**
 * Reads access_tokens.xml. Throws unless the whole document is there, so that an error page or a
 * truncated answer is never mistaken for a list with nobody on it.
 */
export function parseAccessTokensXml(xml: string): string[] {
  const doc = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim()
    .replace(/^<\?xml[^>]*\?>/, '')
    .trim();
  const root = TOKEN_LIST_ROOT.exec(doc);
  const selfClosing = root?.[0].endsWith('/>') ?? false;
  if (!root || (selfClosing ? doc !== root[0] : !doc.endsWith(`</${root[1]}>`))) {
    throw new Error('plex.tv access list is not a complete XML document of the expected kind');
  }

  const seen = new Set<string>();
  for (const [element] of doc.matchAll(TOKEN_ELEMENT)) {
    const tok = xmlAttr(element, 'token');
    if (!tok) throw new Error('plex.tv access list has an entry without a token');
    seen.add(tok);
  }
  const hasChildren = !selfClosing && doc.slice(root[0].length, doc.lastIndexOf('</')).trim() !== '';
  if (seen.size === 0 && hasChildren) {
    throw new Error('plex.tv access list has unrecognised contents');
  }
  return Array.from(seen);
}

export class PlexTvClient {
  readonly identity: PlexIdentity;
  readonly baseUrl: string;
  readonly serversUrl: string;

  private readonly isEnabled: () => boolean;

  constructor(
    identity: PlexIdentity,
    isEnabled: () => boolean,
    baseUrl = PLEX_TV_BASE,
    serversUrl = SERVERS_PLEX_TV_BASE,
  ) {
    this.identity = identity;
    this.isEnabled = isEnabled;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.serversUrl = serversUrl.replace(/\/+$/, '');
  }

  private headers(token?: string, accept = 'application/json', contentType?: string): Record<string, string> {
    const h: Record<string, string> = {
      Accept: accept,
      'X-Plex-Product': this.identity.product,
      'X-Plex-Version': this.identity.version,
      'X-Plex-Client-Identifier': this.identity.clientIdentifier,
      'X-Plex-Device-Name': this.identity.deviceName,
      'X-Plex-Device': this.identity.device,
      'X-Plex-Platform': this.identity.platform,
      'X-Plex-Platform-Version': this.identity.platformVersion,
    };
    if (this.identity.provides) {
      h['X-Plex-Provides'] = this.identity.provides;
    }
    if (token) {
      h['X-Plex-Token'] = token;
    }
    if (contentType) {
      h['Content-Type'] = contentType;
    }
    return h;
  }

  private async request(opts: {
    method: string;
    host?: string;
    path: string;
    query?: URLSearchParams;
    token?: string;
    tokenQueryOnly?: boolean;
    tokenQueryName?: string;
    accept?: string;
    body?: string | Uint8Array;
    contentType?: string;
    timeoutMs?: number;
    okStatuses?: number[];
  }): Promise<{ status: number; body: string; buffer: Buffer }> {
    // Every HTTP request to plex.tv goes through here, so this covers all callers.
    if (!this.isEnabled()) throw new PlexTvDisabledError();
    const host = opts.host ?? this.baseUrl;
    const qs = new URLSearchParams(opts.query);
    if (opts.token && (opts.tokenQueryOnly || opts.tokenQueryName)) {
      qs.set(opts.tokenQueryName ?? 'X-Plex-Token', opts.token);
    }
    const queryStr = qs.toString();
    const url = `${host}${opts.path}${queryStr ? `?${queryStr}` : ''}`;

    const headerToken = opts.tokenQueryOnly ? undefined : opts.token;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 25_000);
    try {
      const resp = await fetch(url, {
        method: opts.method,
        headers: this.headers(headerToken, opts.accept ?? 'application/json', opts.contentType),
        body:
          opts.body === undefined
            ? undefined
            : typeof opts.body === 'string'
              ? opts.body
              : (opts.body as unknown as BodyInit),
        signal: controller.signal,
      });
      const arrayBuf = await resp.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const body = buffer.toString('utf8');
      const ok = resp.ok || (opts.okStatuses?.includes(resp.status) ?? false);
      if (!ok) {
        throw new PlexTvError(
          resp.status,
          `plex.tv ${opts.method} ${opts.path} failed with HTTP ${resp.status}`,
          body.slice(0, 400),
        );
      }
      return { status: resp.status, body, buffer };
    } finally {
      clearTimeout(timer);
    }
  }

  async createPin(): Promise<PlexPin> {
    const q = new URLSearchParams({ strong: 'true' });
    const res = await this.request({ method: 'POST', path: '/api/v2/pins', query: q });
    const data = JSON.parse(res.body) as {
      id: number;
      code: string;
      clientIdentifier: string;
      authToken?: string | null;
      expiresIn?: number;
      expiresAt?: string;
    };
    return {
      id: data.id,
      code: data.code,
      clientIdentifier: data.clientIdentifier,
      authToken: data.authToken ?? undefined,
      expiresIn: data.expiresIn,
      expiresAt: data.expiresAt,
    };
  }

  async checkPin(id: number, code: string): Promise<PlexPin> {
    const q = new URLSearchParams({ code });
    const res = await this.request({ method: 'GET', path: `/api/v2/pins/${id}`, query: q });
    const data = JSON.parse(res.body) as {
      id: number;
      code: string;
      clientIdentifier: string;
      authToken?: string | null;
      expiresIn?: number;
      expiresAt?: string;
    };
    return {
      id: data.id,
      code: data.code,
      clientIdentifier: data.clientIdentifier,
      authToken: data.authToken ?? undefined,
      expiresIn: data.expiresIn,
      expiresAt: data.expiresAt,
    };
  }

  authUrl(pin: PlexPin, forwardUrl?: string): string {
    const q = new URLSearchParams();
    q.set('clientID', this.identity.clientIdentifier);
    q.set('code', pin.code);
    q.set('context[device][product]', this.identity.product);
    q.set('context[device][version]', this.identity.version);
    q.set('context[device][platform]', this.identity.platform);
    q.set('context[device][deviceName]', this.identity.deviceName);
    if (forwardUrl) {
      q.set('forwardUrl', forwardUrl);
    }
    return `${APP_PLEX_TV_AUTH}#?${q.toString()}`;
  }

  async getClaimToken(userToken: string): Promise<string> {
    const res = await this.request({
      method: 'GET',
      path: '/api/claim/token.json',
      token: userToken,
    });
    const parsed = JSON.parse(res.body) as { token?: string };
    if (!parsed.token || !parsed.token.startsWith('claim-')) {
      throw new Error('Unexpected claim token response from plex.tv');
    }
    return parsed.token;
  }

  async exchangeClaim(claimToken: string): Promise<string> {
    if (this.identity.provides !== 'server') {
      throw new Error('exchangeClaim requires server identity (X-Plex-Provides: server)');
    }
    const q = new URLSearchParams({ token: claimToken.trim() });
    const res = await this.request({
      method: 'POST',
      path: '/api/claim/exchange',
      query: q,
      accept: 'application/xml',
    });
    const token = extractAuthTokenFromBody(res.body);
    if (!token) {
      throw new Error('Claim exchange response did not include an authentication token');
    }
    return token;
  }

  async getUser(token: string): Promise<PlexAccount> {
    const q = new URLSearchParams({ includeSubscriptions: '1' });
    const res = await this.request({
      method: 'GET',
      host: this.serversUrl,
      path: '/api/v2/user',
      query: q,
      token,
      accept: 'application/json',
    });
    const data = JSON.parse(res.body) as Partial<PlexAccount>;
    if (!data.id) {
      throw new Error('plex.tv /api/v2/user response missing id');
    }
    return {
      id: data.id,
      uuid: data.uuid,
      username: data.username ?? data.title ?? String(data.id),
      title: data.title,
      friendlyName: data.friendlyName,
      email: data.email,
      thumb: data.thumb,
      authToken: data.authToken,
      home: Boolean(data.home),
      homeAdmin: Boolean(data.homeAdmin),
    };
  }

  async publishConnections(serverToken: string, uris: string[], flags?: PublishFlags): Promise<void> {
    const q = new URLSearchParams();
    if (uris.length === 0) {
      q.append('Connection[][uri]', '');
    } else {
      for (const uri of uris) {
        q.append('Connection[][uri]', uri);
      }
    }
    if (flags) {
      q.set('httpsEnabled', flags.httpsEnabled ? '1' : '0');
      q.set('httpsRequired', flags.httpsRequired ? '1' : '0');
      q.set('dnsRebindingProtection', flags.dnsRebindingProtection ? '1' : '0');
      q.set('natLoopbackSupported', flags.natLoopbackSupported ? '1' : '0');
    }
    await this.request({
      method: 'PUT',
      path: `/devices/${encodeURIComponent(this.identity.clientIdentifier)}`,
      query: q,
      token: serverToken,
      accept: 'application/xml',
    });
  }

  async registerServer(serverToken: string, reg: ServerRegistration): Promise<void> {
    const localList = reg.localAddresses.filter(Boolean).join(',');
    const libs = reg.libraries ?? [];
    const dirLines = libs
      .map(
        (lib) =>
          `  <Directory key="${lib.key}" type="${escapeXml(lib.type)}" title="${escapeXml(lib.title)}" uuid="${escapeXml(lib.uuid)}" />`,
      )
      .join('\n');
    const port = reg.port || reg.privatePort;
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<MediaContainer size="${1 + libs.length}">\n` +
      `  <Server name="${escapeXml(reg.name)}" ` +
      `localAddresses="${escapeXml(localList)}" ` +
      `port="${port}" ` +
      `machineIdentifier="${escapeXml(this.identity.clientIdentifier)}" ` +
      `version="${escapeXml(reg.version)}" ` +
      `date="${pmsRegistrationDate()}" ` +
      `relay="0" />\n` +
      (dirLines ? dirLines + '\n' : '') +
      `</MediaContainer>\n`;

    await this.request({
      method: 'POST',
      host: this.serversUrl,
      path: '/servers.xml',
      token: serverToken,
      tokenQueryOnly: true,
      tokenQueryName: 'auth_token',
      body: xml,
      contentType: 'application/xml',
      accept: 'application/xml',
    });
  }

  async getResources(token: string): Promise<PlexResource[]> {
    const q = new URLSearchParams({ includeHttps: '1', includeRelay: '1', includeIPv6: '1' });
    const res = await this.request({
      method: 'GET',
      path: '/api/v2/resources',
      query: q,
      token,
    });
    const list = JSON.parse(res.body) as Array<Record<string, unknown>>;
    return list.map((r) => ({
      name: String(r.name ?? ''),
      clientIdentifier: String(r.clientIdentifier ?? ''),
      provides: String(r.provides ?? ''),
      publicAddress: r.publicAddress ? String(r.publicAddress) : undefined,
      owned: toBool(r.owned),
      presence: toBool(r.presence),
      connections: Array.isArray(r.connections)
        ? (r.connections as Array<Record<string, unknown>>).map((c) => ({
            protocol: String(c.protocol ?? 'http'),
            address: String(c.address ?? ''),
            port: Number(c.port ?? 32400),
            uri: String(c.uri ?? ''),
            local: toBool(c.local),
            relay: toBool(c.relay),
            IPv6: toBool(c.IPv6),
          }))
        : [],
    }));
  }

  /** An empty result means nobody is listed; any failure to fetch the list throws. */
  async getAccessTokens(serverToken: string): Promise<string[]> {
    const res = await this.request({
      method: 'GET',
      path: `/api/servers/${encodeURIComponent(this.identity.clientIdentifier)}/access_tokens.xml`,
      token: serverToken,
      accept: 'application/xml',
    });
    return parseAccessTokensXml(res.body);
  }

  async getPubsubServers(serverToken: string): Promise<string[]> {
    const res = await this.request({
      method: 'GET',
      path: '/services/pubsub/servers',
      token: serverToken,
      accept: 'application/xml',
    });
    const hosts: string[] = [];
    const re = /<Server\b[^>]*host="([^"]+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(res.body)) !== null) {
      if (m[1].trim()) hosts.push(m[1].trim());
    }
    if (hosts.length === 0) {
      throw new Error('plex.tv returned empty pubsub server list');
    }
    return hosts;
  }

  async getCertificateSubject(serverToken: string): Promise<CertificateSubject> {
    const res = await this.request({
      method: 'GET',
      host: this.serversUrl,
      path: `/api/v2/devices/${encodeURIComponent(this.identity.clientIdentifier)}/certificate/subject`,
      token: serverToken,
      accept: 'application/xml',
    });
    const commonNameAttr = xmlAttr(res.body, 'commonName') ?? '';
    const subjectAttr = xmlAttr(res.body, 'subject') ?? '';
    const hashMatch = (commonNameAttr || res.body).match(/\*\.([0-9a-z]+)\.plex\.direct/i);
    if (!hashMatch) {
      throw new Error('plex.tv certificate subject response missing plex.direct wildcard name');
    }
    const hash = hashMatch[1].toLowerCase();
    let rawSubject: Buffer | undefined;
    if (subjectAttr.trim()) {
      const der = Buffer.from(subjectAttr.trim(), 'base64');
      if (der.length > 0 && der[0] === 0x30) {
        rawSubject = der;
      }
    }
    return {
      commonName: `*.${hash}.plex.direct`,
      hash,
      rawSubject,
    };
  }

  /**
   * Uploads CSR exactly as PMS 1.43.4 / Ether does:
   * - multipart/form-data
   * - single part named "file" with NO filename parameter
   * - Content-Type: application/x-pem-file
   */
  async uploadCertificateCsr(
    serverToken: string,
    csrPem: string,
    reason: 'missing' | 'expiring' = 'missing',
    invalidIn = 0,
  ): Promise<void> {
    const boundary = `----jellyfin2plex${Date.now().toString(16)}`;
    const part =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"\r\n` +
      `Content-Type: application/x-pem-file\r\n` +
      `\r\n` +
      `${csrPem}` +
      (csrPem.endsWith('\n') ? '' : '\n') +
      `\r\n--${boundary}--\r\n`;

    const q = new URLSearchParams({
      reason,
      invalidIn: String(invalidIn),
    });

    await this.request({
      method: 'PUT',
      host: this.serversUrl,
      path: `/api/v2/devices/${encodeURIComponent(this.identity.clientIdentifier)}/certificate/csr`,
      query: q,
      token: serverToken,
      body: Buffer.from(part, 'utf8'),
      contentType: `multipart/form-data; boundary=${boundary}`,
      accept: 'application/xml, application/json;q=0.9',
      timeoutMs: 30_000,
    });
  }

  async downloadCertificate(serverToken: string): Promise<{ status: number; body: string; buffer: Buffer }> {
    return this.request({
      method: 'GET',
      host: this.serversUrl,
      path: `/api/v2/devices/${encodeURIComponent(this.identity.clientIdentifier)}/certificate/download`,
      token: serverToken,
      accept: 'application/x-pem-file, application/json;q=0.9, */*;q=0.8',
      okStatuses: [202],
      timeoutMs: 20_000,
    });
  }
}
