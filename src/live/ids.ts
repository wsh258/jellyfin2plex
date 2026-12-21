import type { VirtualSection } from '../store.js';
import type { LivePlatform } from './types.js';

export const LIVE_SECTION_LIBRARY_ID = 'live:main';

export function isLiveSection(sec?: VirtualSection | null): boolean {
  return Boolean(sec && (sec.provider === 'live' || sec.libraryId === LIVE_SECTION_LIBRARY_ID));
}

export function isLiveId(rawId?: string | null): boolean {
  return Boolean(rawId && rawId.startsWith('live:'));
}

export function isLivePlatform(val?: string | null): val is LivePlatform {
  return val === 'douyu' || val === 'huya' || val === 'douyin';
}

export function makeLiveRoomId(platform: LivePlatform, roomId: string): string {
  return `live:${platform}:${roomId.trim()}`;
}

export function parseLiveId(rawId: string): { platform: LivePlatform; roomId: string } | null {
  if (!rawId.startsWith('live:')) return null;
  const parts = rawId.split(':');
  if (parts.length !== 3) return null;
  const platform = parts[1];
  const roomId = parts[2]?.trim();
  if (!isLivePlatform(platform) || !roomId) return null;
  return { platform, roomId };
}

export function platformLabel(platform: LivePlatform): string {
  switch (platform) {
    case 'douyu':
      return '斗鱼';
    case 'huya':
      return '虎牙';
    case 'douyin':
      return '抖音';
  }
}

export function parseRoomInput(
  raw: string,
  fallbackPlatform?: LivePlatform,
): { platform: LivePlatform; roomId: string } | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;

  // Match explicit prefix: douyu:100 / huya:998 / douyin:141601416352
  const prefMatch = s.match(/^(douyu|huya|douyin)[:\s]+([0-9a-zA-Z_-]+)$/i);
  if (prefMatch) {
    return {
      platform: prefMatch[1].toLowerCase() as LivePlatform,
      roomId: prefMatch[2],
    };
  }

  // Match URLs
  const dyUrl = s.match(/douyu\.com\/(?:topic\/[^?]+\?rid=)?(\d+)/i);
  if (dyUrl) return { platform: 'douyu', roomId: dyUrl[1] };

  const hyUrl = s.match(/huya\.com\/([0-9a-zA-Z_-]+)/i);
  if (hyUrl) return { platform: 'huya', roomId: hyUrl[1] };

  const dyinUrl = s.match(/live\.douyin\.com\/(\d+)/i);
  if (dyinUrl) return { platform: 'douyin', roomId: dyinUrl[1] };

  // Plain room ID with fallback platform
  if (fallbackPlatform && /^[0-9a-zA-Z_-]+$/.test(s)) {
    return { platform: fallbackPlatform, roomId: s };
  }

  return null;
}

export function normalizeHttpUrl(raw?: string): string {
  if (!raw) return '';
  const s = String(raw).trim();
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('http://') && s.includes('hdslb.com')) return `https://${s.slice(7)}`;
  return s;
}
