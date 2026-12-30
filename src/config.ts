import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LogLevel } from './logger.js';

export type StrmMode = 'jellyfin' | 'proxy' | 'redirect';
export type AssSubtitleMode = 'sidecar' | 'burn';

export interface AppConfig {
  jellyfinUrl: string;
  jellyfinApiKey: string;
  jellyfinUserId?: string;
  jellyfinUsername?: string;
  plexServerName: string;
  plexPort: number;
  adminPort: number;
  advertiseIp?: string;
  advertisePort: number;
  plexClaim?: string;
  dataDir: string;
  strmMode: StrmMode;
  assSubtitleMode: AssSubtitleMode;
  enablePlexTv: boolean;
  enableGdm: boolean;
  allowUnauthenticatedLan: boolean;
  enableBilibili: boolean;
  bilibiliSectionName: string;
  enableLive: boolean;
  liveSectionName: string;
  adminToken?: string;
  logLevel: LogLevel;
  transcodeDir: string;
  serverVersion: string;
  apiVersion: string;
}

export const PMS_DEFAULT_VERSION = '1.43.4.10903-e5521bd8c';
export const PMS_API_VERSION = '1.2.3';

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val === '') return fallback;
  const lower = val.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off'].includes(lower)) return false;
  return fallback;
}

function parseIntPort(val: string | undefined, fallback: number): number {
  if (!val || !val.trim()) return fallback;
  const n = Number.parseInt(val.trim(), 10);
  if (!Number.isFinite(n) || n < 0 || n > 65535) return fallback;
  return n;
}

function parseStrmMode(val: string | undefined): StrmMode {
  const lower = (val ?? '').trim().toLowerCase();
  if (lower === 'proxy' || lower === 'redirect' || lower === 'jellyfin') return lower;
  return 'jellyfin';
}

function parseAssSubtitleMode(val: string | undefined): AssSubtitleMode {
  return (val ?? '').trim().toLowerCase() === 'burn' ? 'burn' : 'sidecar';
}

function parseLogLevel(val: string | undefined): LogLevel {
  const lower = (val ?? '').trim().toLowerCase();
  if (lower === 'debug' || lower === 'info' || lower === 'warn' || lower === 'error') return lower;
  return 'info';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (env === process.env) {
    loadDotEnvIfPresent(path.resolve(process.cwd(), '.env'));
  }

  const jellyfinUrl = (env.JELLYFIN_URL ?? '').trim().replace(/\/+$/, '');
  const jellyfinApiKey = (env.JELLYFIN_API_KEY ?? '').trim();

  const plexPort = parseIntPort(env.PLEX_PORT, 32400);
  const adminPort = parseIntPort(env.ADMIN_PORT, 32401);
  const advertisePort = parseIntPort(env.ADVERTISE_PORT, plexPort);
  const dataDir = path.resolve((env.DATA_DIR ?? './data').trim() || './data');
  const transcodeDir = path.resolve(
    (env.TRANSCODE_DIR ?? path.join(os.tmpdir(), 'jellyfin2plex-transcode')).trim(),
  );

  return {
    jellyfinUrl,
    jellyfinApiKey,
    jellyfinUserId: env.JELLYFIN_USER_ID?.trim() || undefined,
    jellyfinUsername: env.JELLYFIN_USERNAME?.trim() || undefined,
    plexServerName: (env.PLEX_SERVER_NAME ?? 'Jellyfin2Plex').trim() || 'Jellyfin2Plex',
    plexPort,
    adminPort,
    advertiseIp: env.ADVERTISE_IP?.trim() || undefined,
    advertisePort,
    plexClaim: env.PLEX_CLAIM?.trim() || undefined,
    dataDir,
    strmMode: parseStrmMode(env.STRM_MODE),
    assSubtitleMode: parseAssSubtitleMode(env.ASS_SUBTITLE_MODE),
    enablePlexTv: parseBool(env.ENABLE_PLEX_TV, true),
    enableGdm: parseBool(env.ENABLE_GDM, true),
    allowUnauthenticatedLan: parseBool(env.ALLOW_UNAUTHENTICATED_LAN, false),
    enableBilibili: parseBool(env.ENABLE_BILIBILI, false),
    bilibiliSectionName: (env.BILIBILI_SECTION_NAME ?? '哔哩哔哩').trim() || '哔哩哔哩',
    enableLive: parseBool(env.ENABLE_LIVE, false),
    liveSectionName: (env.LIVE_SECTION_NAME ?? '聚合直播').trim() || '聚合直播',
    adminToken: env.ADMIN_TOKEN?.trim() || undefined,
    logLevel: parseLogLevel(env.LOG_LEVEL),
    transcodeDir,
    serverVersion: PMS_DEFAULT_VERSION,
    apiVersion: PMS_API_VERSION,
  };
}

export function detectLanIPs(advertiseIp?: string): string[] {
  const result = new Set<string>();
  if (advertiseIp) {
    for (const part of advertiseIp.split(',')) {
      const ip = part.trim();
      if (ip) result.add(ip);
    }
    if (result.size > 0) return Array.from(result);
  }

  const ifaces = os.networkInterfaces();
  const preferred: string[] = [];
  const secondary: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const lowerName = name.toLowerCase();
    const isVirtual =
      lowerName.includes('docker') ||
      lowerName.includes('br-') ||
      lowerName.includes('veth') ||
      lowerName.includes('vmnet') ||
      lowerName.includes('virtualbox') ||
      lowerName.includes('wsl') ||
      lowerName.includes('loopback');
    for (const addr of list) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      if (isVirtual) {
        secondary.push(addr.address);
      } else {
        preferred.push(addr.address);
      }
    }
  }
  const chosen = preferred.length > 0 ? preferred : secondary;
  for (const ip of chosen) result.add(ip);
  return Array.from(result);
}

export function isPrivateIp(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  let ip = rawIp.trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Not 100.64.0.0/10: carrier-grade NAT puts other customers of the ISP in it.
  return false;
}
