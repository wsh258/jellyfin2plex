import type { VirtualSection } from '../store.js';

export const BILI_SECTION_LIBRARY_ID = 'bili:main';

export type ParsedBiliId =
  | { kind: 'video'; bvid: string }
  | { kind: 'page'; bvid: string; cid: number; page: number };

export function isBiliSection(sec?: VirtualSection | null): boolean {
  return Boolean(sec && (sec.provider === 'bilibili' || sec.libraryId === BILI_SECTION_LIBRARY_ID));
}

export function isBiliId(rawId?: string | null): boolean {
  return Boolean(rawId && rawId.startsWith('bili:'));
}

export function makeBiliVideoId(bvid: string): string {
  return `bili:v:${bvid}`;
}

export function makeBiliPageId(bvid: string, cid: number, page: number): string {
  return `bili:p:${bvid}:${cid}:${page}`;
}

export function parseBiliId(rawId: string): ParsedBiliId | null {
  if (!rawId.startsWith('bili:')) return null;
  const parts = rawId.split(':');
  if (parts[1] === 'v' && parts.length === 3 && parts[2]) {
    return { kind: 'video', bvid: parts[2] };
  }
  if (parts[1] === 'p' && parts.length === 5 && parts[2]) {
    const cid = Number.parseInt(parts[3], 10);
    const page = Number.parseInt(parts[4], 10);
    if (Number.isFinite(cid) && cid > 0 && Number.isFinite(page) && page > 0) {
      return { kind: 'page', bvid: parts[2], cid, page };
    }
  }
  return null;
}

export function stripHtmlTags(raw: string): string {
  return String(raw ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

export function normalizeBiliImageUrl(raw?: string): string {
  if (!raw) return '';
  if (raw.startsWith('//')) return `https:${raw}`;
  if (raw.startsWith('http://')) return `https://${raw.slice(7)}`;
  return raw;
}

export function parseBiliDurationText(raw: number | string | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (typeof raw !== 'string') return 0;
  const s = raw.trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);
  const segs = s.split(':').map((p) => Number.parseInt(p, 10));
  if (segs.some((n) => !Number.isFinite(n))) return 0;
  if (segs.length === 2) return segs[0] * 60 + segs[1];
  if (segs.length === 3) return segs[0] * 3600 + segs[1] * 60 + segs[2];
  return 0;
}
