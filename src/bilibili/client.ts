import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { createLogger } from '../logger.js';
import type { Store } from '../store.js';
import {
  BILI_SECTION_LIBRARY_ID,
  normalizeBiliImageUrl,
  parseBiliDurationText,
  stripHtmlTags,
} from './ids.js';
import { generateQrSvg } from './qrcode.js';
import type {
  BilibiliAuthState,
  BilibiliPublicStatus,
  BiliPlayUrlResult,
  BiliQrGenerateResult,
  BiliQrPollResult,
  BiliSubtitleCue,
  BiliSubtitleTrack,
  BiliVideoDetail,
  BiliVideoSummary,
} from './types.js';

const log = createLogger('bilibili');

export const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const MIXIN_KEY_ENC_TAB: readonly number[] = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export function getWbiMixinKey(orig: string): string {
  return MIXIN_KEY_ENC_TAB.map((i) => orig[i] ?? '').join('').slice(0, 32);
}

export function signWbiParams(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  wts?: number,
): Record<string, string> {
  const mixinKey = getWbiMixinKey(imgKey + subKey);
  const currWts = wts ?? Math.floor(Date.now() / 1000);
  const entries: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    entries[k] = String(v).replace(/[!'()*]/g, '');
  }
  entries.wts = String(currWts);

  const query = Object.keys(entries)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(entries[k])}`)
    .join('&');

  entries.w_rid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return entries;
}

function extractKeyFromWbiUrl(urlStr?: string): string {
  if (!urlStr) return '';
  const clean = urlStr.split('?')[0];
  const last = clean.slice(clean.lastIndexOf('/') + 1);
  return last.includes('.') ? last.slice(0, last.lastIndexOf('.')) : last;
}

function atomicWriteJsonSecure(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonOrNull<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const WBI_TTL_MS = 30 * 60 * 1000;
const SUMMARY_CACHE_MAX = 1000;
const VALID_BILI_QUALITIES = [120, 116, 112, 80, 64] as const;

export class BilibiliClient {
  private readonly config: AppConfig;
  private readonly store: Store;
  private readonly authPath: string;
  private auth: BilibiliAuthState;

  private wbiKeys: { imgKey: string; subKey: string; fetchedAt: number } | null = null;
  private apiCache = new Map<string, CacheEntry<unknown>>();
  private summaryCache = new Map<string, BiliVideoSummary>();
  private lastProgressReportAt = new Map<string, number>();
  private rcmdFreshIdx = 0;
  private defaultFavFolderId: { uid: number; id: number; expiresAt: number } | null = null;
  private dynamicCursor: {
    items: BiliVideoSummary[];
    nextOffset?: string;
    hasMore: boolean;
    updatedAt: number;
  } | null = null;

  constructor(config: AppConfig, store: Store) {
    this.config = config;
    this.store = store;
    this.authPath = path.join(config.dataDir, 'bilibili.json');
    const loaded = readJsonOrNull<Partial<BilibiliAuthState>>(this.authPath);
    this.auth = {
      enabled: Boolean(loaded?.enabled ?? config.enableBilibili),
      sessdata: loaded?.sessdata,
      biliJct: loaded?.biliJct,
      dedeUserId: loaded?.dedeUserId,
      refreshToken: loaded?.refreshToken,
      buvid3: loaded?.buvid3,
      buvid4: loaded?.buvid4,
      uid: loaded?.uid,
      uname: loaded?.uname,
      face: loaded?.face,
      vipType: loaded?.vipType,
      vipStatus: loaded?.vipStatus,
      vipLabel: loaded?.vipLabel,
      preferQuality:
        typeof loaded?.preferQuality === 'number' &&
        (VALID_BILI_QUALITIES as readonly number[]).includes(loaded.preferQuality)
          ? loaded.preferQuality
          : 120,
      updatedAt: loaded?.updatedAt,
    };
  }

  getPreferredQuality(): number {
    const qn = this.auth.preferQuality;
    return typeof qn === 'number' && (VALID_BILI_QUALITIES as readonly number[]).includes(qn) ? qn : 120;
  }

  setPreferredQuality(qn: number): BilibiliPublicStatus {
    const valid = (VALID_BILI_QUALITIES as readonly number[]).includes(qn) ? qn : 120;
    this.auth.preferQuality = valid;
    this.saveAuth();
    return this.getPublicStatus();
  }

  private saveAuth(): void {
    this.auth.updatedAt = new Date().toISOString();
    atomicWriteJsonSecure(this.authPath, this.auth);
  }

  isActive(): boolean {
    return Boolean(this.config.enableBilibili || this.auth.enabled || this.auth.sessdata);
  }

  isLoggedIn(): boolean {
    return Boolean(this.auth.sessdata);
  }

  getMediaHeaders(): Record<string, string> {
    return {
      'User-Agent': DESKTOP_CHROME_UA,
      Referer: 'https://www.bilibili.com/',
      Origin: 'https://www.bilibili.com',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
  }

  private buildCookieHeader(): string {
    const parts: string[] = [];
    if (this.auth.buvid3) parts.push(`buvid3=${this.auth.buvid3}`);
    if (this.auth.buvid4) parts.push(`buvid4=${this.auth.buvid4}`);
    if (this.auth.sessdata) parts.push(`SESSDATA=${this.auth.sessdata}`);
    if (this.auth.biliJct) parts.push(`bili_jct=${this.auth.biliJct}`);
    if (this.auth.dedeUserId) parts.push(`DedeUserID=${this.auth.dedeUserId}`);
    return parts.join('; ');
  }

  private apiHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.getMediaHeaders(),
      Accept: 'application/json, text/plain, */*',
      ...extra,
    };
    const cookie = this.buildCookieHeader();
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  private getCached<T>(key: string): T | undefined {
    const entry = this.apiCache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.apiCache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  private setCached<T>(key: string, value: T, ttlMs: number): T {
    if (this.apiCache.size > 300) {
      const now = Date.now();
      for (const [k, v] of this.apiCache) {
        if (now > v.expiresAt) this.apiCache.delete(k);
      }
    }
    this.apiCache.set(key, { expiresAt: Date.now() + ttlMs, value });
    return value;
  }

  private rememberSummary(item: BiliVideoSummary): BiliVideoSummary {
    if (!item.bvid) return item;
    if (this.summaryCache.has(item.bvid)) {
      this.summaryCache.delete(item.bvid);
    }
    this.summaryCache.set(item.bvid, item);
    while (this.summaryCache.size > SUMMARY_CACHE_MAX) {
      const oldest = this.summaryCache.keys().next().value;
      if (oldest === undefined) break;
      this.summaryCache.delete(oldest);
    }
    return item;
  }

  getCachedSummary(bvid: string): BiliVideoSummary | undefined {
    return this.summaryCache.get(bvid);
  }

  syncSection(): void {
    const desired = this.isActive()
      ? [
          {
            libraryId: BILI_SECTION_LIBRARY_ID,
            type: 'movie' as const,
            title: this.config.bilibiliSectionName,
            sourceName: 'Bilibili (Web)',
            isSplit: false,
          },
        ]
      : [];
    this.store.syncProviderSections('bilibili', desired);
  }

  getPublicStatus(): BilibiliPublicStatus {
    const sec = this.store.getSections().find((s) => s.provider === 'bilibili' || s.libraryId === BILI_SECTION_LIBRARY_ID);
    return {
      enabled: this.isActive(),
      configEnabled: this.config.enableBilibili,
      loggedIn: this.isLoggedIn(),
      uid: this.auth.uid,
      uname: this.auth.uname,
      face: this.auth.face,
      vipType: this.auth.vipType,
      vipStatus: this.auth.vipStatus,
      vipLabel: this.auth.vipLabel,
      preferQuality: this.getPreferredQuality(),
      sectionId: sec?.sectionId,
      updatedAt: this.auth.updatedAt,
    };
  }

  async initialize(): Promise<void> {
    this.syncSection();
    if (!this.isActive()) return;
    try {
      if (!this.auth.buvid3) {
        await this.ensureBuvid();
      }
      await this.fetchNav(true);
      log.info('Bilibili provider initialized', {
        enabled: true,
        loggedIn: this.isLoggedIn(),
        uname: this.auth.uname,
        vipLabel: this.auth.vipLabel,
      });
    } catch (err) {
      log.warn('Bilibili initialization check failed (will retry on requests)', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async requestJson<T>(
    url: string,
    opts?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; cacheTtlMs?: number },
  ): Promise<{ code: number; message: string; data: T }> {
    const method = opts?.method ?? 'GET';
    if (method === 'GET' && opts?.cacheTtlMs) {
      const cached = this.getCached<{ code: number; message: string; data: T }>(url);
      if (cached) return cached;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 12_000);
    try {
      const res = await fetch(url, {
        method,
        headers: this.apiHeaders(opts?.headers),
        body: opts?.body,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Bilibili HTTP ${res.status}`);
      }
      const json = (await res.json()) as { code: number; message: string; data: T };
      if (method === 'GET' && opts?.cacheTtlMs && json.code === 0) {
        this.setCached(url, json, opts.cacheTtlMs);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureBuvid(): Promise<void> {
    try {
      const res = await this.requestJson<{ b_3?: string; b_4?: string }>(
        'https://api.bilibili.com/x/frontend/finger/spi',
        { timeoutMs: 8000 },
      );
      if (res.code === 0 && res.data?.b_3) {
        this.auth.buvid3 = res.data.b_3;
        if (res.data.b_4) this.auth.buvid4 = res.data.b_4;
        this.saveAuth();
      }
    } catch (err) {
      log.debug('Failed to fetch Bilibili buvid3', { err: err instanceof Error ? err.message : String(err) });
    }
  }

  private async fetchNav(updateProfile = false): Promise<{ imgKey: string; subKey: string }> {
    interface NavData {
      isLogin?: boolean;
      mid?: number;
      uname?: string;
      face?: string;
      vipType?: number;
      vipStatus?: number;
      vip_label?: { text?: string };
      wbi_img?: { img_url?: string; sub_url?: string };
    }
    const res = await this.requestJson<NavData>('https://api.bilibili.com/x/web-interface/nav', {
      timeoutMs: 10_000,
    });
    const d = res.data ?? {};
    const imgKey = extractKeyFromWbiUrl(d.wbi_img?.img_url);
    const subKey = extractKeyFromWbiUrl(d.wbi_img?.sub_url);
    if (imgKey && subKey) {
      this.wbiKeys = { imgKey, subKey, fetchedAt: Date.now() };
    }

    if (updateProfile && this.auth.sessdata) {
      if (d.isLogin) {
        this.auth.uid = d.mid;
        this.auth.uname = d.uname;
        this.auth.face = normalizeBiliImageUrl(d.face);
        this.auth.vipType = d.vipType;
        this.auth.vipStatus = d.vipStatus;
        this.auth.vipLabel = d.vip_label?.text || (d.vipStatus === 1 ? '大会员' : '普通会员');
        this.saveAuth();
      } else if (res.code === -101) {
        log.warn('Bilibili saved session expired (-101)');
      }
    }

    if (!imgKey || !subKey) {
      throw new Error('Failed to obtain Bilibili WBI keys from nav endpoint');
    }
    return { imgKey, subKey };
  }

  private async ensureWbiKeys(): Promise<{ imgKey: string; subKey: string }> {
    if (this.wbiKeys && Date.now() - this.wbiKeys.fetchedAt < WBI_TTL_MS) {
      return { imgKey: this.wbiKeys.imgKey, subKey: this.wbiKeys.subKey };
    }
    return this.fetchNav(false);
  }

  private async buildSignedUrl(baseUrl: string, params: Record<string, string | number>): Promise<string> {
    if (!this.auth.buvid3) await this.ensureBuvid();
    const { imgKey, subKey } = await this.ensureWbiKeys();
    const signed = signWbiParams(params, imgKey, subKey);
    const qs = new URLSearchParams(signed);
    return `${baseUrl}?${qs.toString()}`;
  }

  // ==================== Auth / QR Login ====================

  async startQrLogin(): Promise<BiliQrGenerateResult> {
    if (!this.auth.buvid3) await this.ensureBuvid();
    const res = await this.requestJson<{ url?: string; qrcode_key?: string }>(
      'https://passport.bilibili.com/x/passport-login/web/qrcode/generate',
      { timeoutMs: 10_000 },
    );
    if (res.code !== 0 || !res.data?.url || !res.data?.qrcode_key) {
      throw new Error(res.message || `Bilibili QR generate failed (code ${res.code})`);
    }
    const svg = generateQrSvg(res.data.url, 220);
    return {
      qrcodeKey: res.data.qrcode_key,
      url: res.data.url,
      svg,
    };
  }

  async pollQrLogin(qrcodeKey: string): Promise<BiliQrPollResult> {
    const cleanKey = qrcodeKey.trim();
    if (!cleanKey) {
      return { status: 'error', code: -1, message: '缺少 qrcode_key' };
    }
    const url = `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(cleanKey)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(url, { headers: this.apiHeaders(), signal: controller.signal });
      if (!res.ok) {
        return { status: 'error', code: res.status, message: `HTTP ${res.status}` };
      }
      const json = (await res.json()) as {
        code: number;
        message: string;
        data?: { code: number; message: string; url?: string; refresh_token?: string };
      };
      const innerCode = json.data?.code ?? json.code;
      const innerMsg = json.data?.message ?? json.message ?? '';

      if (innerCode === 86101) {
        return { status: 'waiting', code: innerCode, message: '等待手机哔哩哔哩 App 扫码' };
      }
      if (innerCode === 86090) {
        return { status: 'scanned', code: innerCode, message: '已扫码，请在手机上点击确认登录' };
      }
      if (innerCode === 86038) {
        return { status: 'expired', code: innerCode, message: '二维码已过期，请重新获取' };
      }
      if (innerCode !== 0) {
        return { status: 'error', code: innerCode, message: innerMsg || `状态码 ${innerCode}` };
      }

      // Extract cookies from Set-Cookie headers first, fallback to data.url query params
      const cookieMap = new Map<string, string>();
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const sc of setCookies) {
        const pair = sc.split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) {
          cookieMap.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
        }
      }
      if (json.data?.url) {
        try {
          const parsedUrl = new URL(json.data.url);
          for (const [k, v] of parsedUrl.searchParams.entries()) {
            if (!cookieMap.has(k) && v) cookieMap.set(k, v);
          }
        } catch {
          // ignore malformed redirect URL
        }
      }

      const sessdata = cookieMap.get('SESSDATA');
      if (!sessdata) {
        return { status: 'error', code: -1, message: '登录成功但未提取到 SESSDATA' };
      }

      this.auth.enabled = true;
      this.auth.sessdata = sessdata;
      this.auth.biliJct = cookieMap.get('bili_jct') ?? this.auth.biliJct;
      this.auth.dedeUserId = cookieMap.get('DedeUserID') ?? this.auth.dedeUserId;
      if (json.data?.refresh_token) this.auth.refreshToken = json.data.refresh_token;
      this.saveAuth();
      this.apiCache.clear();

      if (!this.auth.buvid3) await this.ensureBuvid();
      await this.fetchNav(true);
      this.syncSection();
      log.info('Bilibili QR login succeeded', { uname: this.auth.uname, vipLabel: this.auth.vipLabel });

      return {
        status: 'confirmed',
        code: 0,
        message: `登录成功：${this.auth.uname || this.auth.uid || 'OK'}`,
        user: this.getPublicStatus(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async setManualCookie(rawCookie: string): Promise<BilibiliPublicStatus> {
    const cookieMap = new Map<string, string>();
    for (const part of rawCookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k && v) cookieMap.set(k, v);
    }
    const sessdata = cookieMap.get('SESSDATA');
    if (!sessdata) {
      throw new Error('Cookie 中未找到 SESSDATA');
    }

    const prev = { ...this.auth };
    this.auth.enabled = true;
    this.auth.sessdata = sessdata;
    if (cookieMap.has('bili_jct')) this.auth.biliJct = cookieMap.get('bili_jct');
    if (cookieMap.has('DedeUserID')) this.auth.dedeUserId = cookieMap.get('DedeUserID');
    if (cookieMap.has('buvid3')) this.auth.buvid3 = cookieMap.get('buvid3');

    try {
      const res = await this.requestJson<{
        isLogin?: boolean;
        mid?: number;
        uname?: string;
        face?: string;
        vipType?: number;
        vipStatus?: number;
        vip_label?: { text?: string };
      }>('https://api.bilibili.com/x/web-interface/nav', { timeoutMs: 10_000 });
      if (!res.data?.isLogin) {
        this.auth = prev;
        throw new Error('Cookie 校验失败（未登录或已失效）');
      }
      this.auth.uid = res.data.mid;
      this.auth.uname = res.data.uname;
      this.auth.face = normalizeBiliImageUrl(res.data.face);
      this.auth.vipType = res.data.vipType;
      this.auth.vipStatus = res.data.vipStatus;
      this.auth.vipLabel = res.data.vip_label?.text || (res.data.vipStatus === 1 ? '大会员' : '普通会员');
      this.saveAuth();
      this.apiCache.clear();
      this.wbiKeys = null;
      this.syncSection();
      return this.getPublicStatus();
    } catch (err) {
      this.auth = prev;
      throw err;
    }
  }

  setEnabled(enabled: boolean): BilibiliPublicStatus {
    this.auth.enabled = enabled;
    this.saveAuth();
    this.syncSection();
    return this.getPublicStatus();
  }

  logout(): BilibiliPublicStatus {
    this.auth = {
      enabled: this.auth.enabled,
      buvid3: this.auth.buvid3,
      buvid4: this.auth.buvid4,
    };
    this.saveAuth();
    this.apiCache.clear();
    this.wbiKeys = null;
    this.syncSection();
    return this.getPublicStatus();
  }

  // ==================== Content APIs ====================

  private normalizeArchive(raw: Record<string, unknown>): BiliVideoSummary | null {
    const bvid = String(raw.bvid ?? '').trim();
    if (!bvid) return null;
    const owner = (raw.owner as Record<string, unknown> | undefined) ?? {};
    const stat = (raw.stat as Record<string, unknown> | undefined) ?? {};
    const summary: BiliVideoSummary = {
      bvid,
      aid: Number(raw.aid ?? raw.id ?? 0) || 0,
      cid: Number(raw.cid ?? 0) || 0,
      title: stripHtmlTags(String(raw.title ?? bvid)),
      desc: stripHtmlTags(String(raw.desc ?? raw.description ?? '')),
      pic: normalizeBiliImageUrl(String(raw.pic ?? raw.cover ?? '')),
      durationSec: parseBiliDurationText(raw.duration as number | string | undefined),
      pubdate: Number(raw.pubdate ?? raw.ctime ?? 0) || 0,
      ownerName: String(owner.name ?? raw.author ?? ''),
      ownerMid: Number(owner.mid ?? raw.mid ?? 0) || 0,
      viewCount: Number(stat.view ?? raw.play ?? 0) || 0,
      tname: raw.tname ? String(raw.tname) : raw.typename ? String(raw.typename) : undefined,
      pagesCount: typeof raw.videos === 'number' ? raw.videos : undefined,
    };
    return this.rememberSummary(summary);
  }

  clearFeedCache(): void {
    this.apiCache.clear();
    this.dynamicCursor = null;
  }

  async getRecommendFeed(limit = 20, opts?: { force?: boolean }): Promise<BiliVideoSummary[]> {
    try {
      this.rcmdFreshIdx = (this.rcmdFreshIdx % 999) + 1;
      const idx = this.rcmdFreshIdx;
      const url = await this.buildSignedUrl('https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd', {
        fresh_type: 3,
        version: 1,
        ps: Math.min(Math.max(limit, 1), 30),
        fresh_idx: idx,
        fresh_idx_1h: idx,
      });
      const res = await this.requestJson<{ item?: Array<Record<string, unknown>> }>(
        url,
        opts?.force ? undefined : { cacheTtlMs: 2_000 },
      );
      const list = (res.data?.item ?? [])
        .map((it) => this.normalizeArchive(it))
        .filter((x): x is BiliVideoSummary => Boolean(x))
        .slice(0, limit);
      if (list.length > 0) return list;
    } catch (err) {
      log.warn('Bilibili recommend feed failed, falling back to popular', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return this.getPopularFeed(1, limit);
  }

  async getPopularFeed(page = 1, limit = 20): Promise<BiliVideoSummary[]> {
    const ps = Math.min(Math.max(limit, 1), 50);
    const url = `https://api.bilibili.com/x/web-interface/popular?pn=${Math.max(1, page)}&ps=${ps}`;
    const res = await this.requestJson<{ list?: Array<Record<string, unknown>> }>(url, { cacheTtlMs: 30_000 });
    return (res.data?.list ?? [])
      .map((it) => this.normalizeArchive(it))
      .filter((x): x is BiliVideoSummary => Boolean(x));
  }

  private parseDynamicItems(rawItems: Array<Record<string, unknown>>): BiliVideoSummary[] {
    const out: BiliVideoSummary[] = [];
    for (const item of rawItems) {
      const modules = (item.modules as Record<string, unknown> | undefined) ?? {};
      const author = (modules.module_author as Record<string, unknown> | undefined) ?? {};
      const dyn = (modules.module_dynamic as Record<string, unknown> | undefined) ?? {};
      const major = (dyn.major as Record<string, unknown> | undefined) ?? {};
      const archive = major.archive as Record<string, unknown> | undefined;
      if (!archive?.bvid) continue;
      const stat = (archive.stat as Record<string, unknown> | undefined) ?? {};
      out.push(
        this.rememberSummary({
          bvid: String(archive.bvid),
          aid: Number(archive.aid ?? 0) || 0,
          cid: 0,
          title: stripHtmlTags(String(archive.title ?? archive.bvid)),
          desc: stripHtmlTags(String(archive.desc ?? '')),
          pic: normalizeBiliImageUrl(String(archive.cover ?? '')),
          durationSec: parseBiliDurationText(archive.duration_text as string | undefined),
          pubdate: Number(author.pub_ts ?? 0) || 0,
          ownerName: String(author.name ?? ''),
          ownerMid: Number(author.mid ?? 0) || 0,
          viewCount: Number(stat.play ?? 0) || 0,
        }),
      );
    }
    return out;
  }

  async getDynamicFeedPage(
    startIndex = 0,
    limit = 20,
    force = false,
  ): Promise<{ items: BiliVideoSummary[]; hasMore: boolean }> {
    if (!this.isLoggedIn()) return { items: [], hasMore: false };
    const stale = !this.dynamicCursor || Date.now() - this.dynamicCursor.updatedAt > 10_000;
    if (force || (startIndex === 0 && stale) || !this.dynamicCursor) {
      const url = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all?type=video';
      const res = await this.requestJson<{
        items?: Array<Record<string, unknown>>;
        offset?: string;
        has_more?: boolean;
      }>(url);
      this.dynamicCursor = {
        items: this.parseDynamicItems(res.data?.items ?? []),
        nextOffset: res.data?.offset ? String(res.data.offset) : undefined,
        hasMore: Boolean(res.data?.has_more && res.data?.offset),
        updatedAt: Date.now(),
      };
    }

    const cursor = this.dynamicCursor;
    let safety = 0;
    while (cursor.items.length < startIndex + limit && cursor.hasMore && cursor.nextOffset && safety < 5) {
      safety++;
      const url = `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all?type=video&offset=${encodeURIComponent(cursor.nextOffset)}`;
      const res = await this.requestJson<{
        items?: Array<Record<string, unknown>>;
        offset?: string;
        has_more?: boolean;
      }>(url);
      const more = this.parseDynamicItems(res.data?.items ?? []);
      const seen = new Set(cursor.items.map((x) => x.bvid));
      for (const m of more) {
        if (!seen.has(m.bvid)) {
          seen.add(m.bvid);
          cursor.items.push(m);
        }
      }
      cursor.nextOffset = res.data?.offset ? String(res.data.offset) : undefined;
      cursor.hasMore = Boolean(res.data?.has_more && res.data?.offset);
      cursor.updatedAt = Date.now();
    }

    const slice = cursor.items.slice(startIndex, startIndex + limit);
    return {
      items: slice,
      hasMore: startIndex + slice.length < cursor.items.length || cursor.hasMore,
    };
  }

  async getDynamicFeed(limit = 20, opts?: { force?: boolean }): Promise<BiliVideoSummary[]> {
    const page = await this.getDynamicFeedPage(0, limit, Boolean(opts?.force));
    return page.items;
  }

  async getFavoriteFeed(
    page = 1,
    limit = 20,
    opts?: { force?: boolean },
  ): Promise<{ items: BiliVideoSummary[]; hasMore: boolean }> {
    if (!this.isLoggedIn() || !this.auth.uid) return { items: [], hasMore: false };
    try {
      let folderId: number | undefined;
      if (
        this.defaultFavFolderId &&
        this.defaultFavFolderId.uid === this.auth.uid &&
        Date.now() < this.defaultFavFolderId.expiresAt
      ) {
        folderId = this.defaultFavFolderId.id;
      } else {
        const listRes = await this.requestJson<{ list?: Array<{ id?: number }> }>(
          `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${this.auth.uid}`,
          { cacheTtlMs: 300_000 },
        );
        folderId = listRes.data?.list?.[0]?.id;
        if (folderId) {
          this.defaultFavFolderId = { uid: this.auth.uid, id: folderId, expiresAt: Date.now() + 300_000 };
        }
      }
      if (!folderId) return { items: [], hasMore: false };
      const ps = Math.min(Math.max(limit, 1), 20);
      const res = await this.requestJson<{
        medias?: Array<Record<string, unknown>>;
        has_more?: boolean;
      }>(
        `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${folderId}&pn=${Math.max(1, page)}&ps=${ps}&platform=web`,
        opts?.force ? undefined : { cacheTtlMs: 10_000 },
      );
      const items: BiliVideoSummary[] = [];
      for (const m of res.data?.medias ?? []) {
        if (Number(m.attr ?? 0) === 9) continue;
        const bvid = String(m.bvid ?? '').trim();
        if (!bvid) continue;
        const upper = (m.upper as Record<string, unknown> | undefined) ?? {};
        const cntInfo = (m.cnt_info as Record<string, unknown> | undefined) ?? {};
        items.push(
          this.rememberSummary({
            bvid,
            aid: Number(m.id ?? 0) || 0,
            cid: 0,
            title: stripHtmlTags(String(m.title ?? bvid)),
            desc: stripHtmlTags(String(m.intro ?? '')),
            pic: normalizeBiliImageUrl(String(m.cover ?? '')),
            durationSec: parseBiliDurationText(m.duration as number | undefined),
            pubdate: Number(m.fav_time ?? m.pubtime ?? 0) || 0,
            ownerName: String(upper.name ?? ''),
            ownerMid: Number(upper.mid ?? 0) || 0,
            viewCount: Number(cntInfo.play ?? 0) || 0,
          }),
        );
      }
      return { items, hasMore: Boolean(res.data?.has_more) };
    } catch (err) {
      log.warn('Bilibili favorite feed failed', { err: err instanceof Error ? err.message : String(err) });
      return { items: [], hasMore: false };
    }
  }

  async getToViewFeed(limit = 30, opts?: { force?: boolean }): Promise<BiliVideoSummary[]> {
    if (!this.isLoggedIn()) return [];
    const res = await this.requestJson<{ list?: Array<Record<string, unknown>> }>(
      'https://api.bilibili.com/x/v2/history/toview',
      opts?.force ? undefined : { cacheTtlMs: 5_000 },
    );
    return (res.data?.list ?? [])
      .map((it) => this.normalizeArchive(it))
      .filter((x): x is BiliVideoSummary => Boolean(x))
      .slice(0, limit);
  }

  async getHistoryFeed(limit = 20, opts?: { force?: boolean }): Promise<BiliVideoSummary[]> {
    if (!this.isLoggedIn()) return [];
    const url = `https://api.bilibili.com/x/web-interface/history/cursor?type=archive&ps=${Math.min(Math.max(limit, 1), 30)}`;
    const res = await this.requestJson<{ list?: Array<Record<string, unknown>> }>(
      url,
      opts?.force ? undefined : { cacheTtlMs: 5_000 },
    );
    const out: BiliVideoSummary[] = [];
    for (const row of res.data?.list ?? []) {
      const history = (row.history as Record<string, unknown> | undefined) ?? {};
      const bvid = String(history.bvid ?? '').trim();
      if (!bvid) continue;
      out.push(
        this.rememberSummary({
          bvid,
          aid: Number(history.oid ?? 0) || 0,
          cid: Number(history.cid ?? 0) || 0,
          title: stripHtmlTags(String(row.title ?? bvid)),
          desc: '',
          pic: normalizeBiliImageUrl(String(row.cover ?? '')),
          durationSec: parseBiliDurationText(row.duration as number | undefined),
          pubdate: Number(row.view_at ?? 0) || 0,
          ownerName: String(row.author_name ?? ''),
          ownerMid: Number(row.author_mid ?? 0) || 0,
          viewCount: 0,
          tname: row.tag_name ? String(row.tag_name) : undefined,
        }),
      );
      if (out.length >= limit) break;
    }
    return out;
  }

  async getRegionFeed(rid: number, limit = 20): Promise<BiliVideoSummary[]> {
    try {
      const url = await this.buildSignedUrl('https://api.bilibili.com/x/web-interface/ranking/v2', {
        rid,
        type: 'all',
      });
      const res = await this.requestJson<{ list?: Array<Record<string, unknown>> }>(url, { cacheTtlMs: 60_000 });
      const list = (res.data?.list ?? [])
        .map((it) => this.normalizeArchive(it))
        .filter((x): x is BiliVideoSummary => Boolean(x))
        .slice(0, limit);
      if (list.length > 0) return list;
    } catch (err) {
      log.debug('Bilibili ranking/v2 region feed failed, trying fallback', {
        rid,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    const fallbackUrl = `https://api.bilibili.com/x/web-interface/ranking/region?rid=${rid}&day=3`;
    const res = await this.requestJson<Array<Record<string, unknown>> | { list?: Array<Record<string, unknown>> }>(
      fallbackUrl,
      { cacheTtlMs: 60_000 },
    );
    const rawList = Array.isArray(res.data) ? res.data : res.data?.list ?? [];
    return rawList
      .map((it) => this.normalizeArchive(it))
      .filter((x): x is BiliVideoSummary => Boolean(x))
      .slice(0, limit);
  }

  async searchVideos(query: string, limit = 20): Promise<BiliVideoSummary[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    if (/^BV[0-9A-Za-z]{10}$/i.test(trimmed)) {
      const bv = 'BV' + trimmed.slice(2);
      try {
        return [await this.getVideoDetail(bv)];
      } catch {
        return [];
      }
    }
    const url = await this.buildSignedUrl('https://api.bilibili.com/x/web-interface/wbi/search/type', {
      search_type: 'video',
      keyword: trimmed,
      page: 1,
      page_size: Math.min(Math.max(limit, 1), 40),
    });
    const res = await this.requestJson<{ result?: Array<Record<string, unknown>> }>(url, { cacheTtlMs: 45_000 });
    if (res.code !== 0) {
      log.warn('Bilibili search returned error', { code: res.code, message: res.message });
      return [];
    }
    return (res.data?.result ?? [])
      .map((it) => this.normalizeArchive(it))
      .filter((x): x is BiliVideoSummary => Boolean(x))
      .slice(0, limit);
  }

  async getVideoDetail(bvid: string): Promise<BiliVideoDetail> {
    const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    const res = await this.requestJson<Record<string, unknown>>(url, { cacheTtlMs: 5 * 60_000 });
    if (res.code !== 0 || !res.data) {
      throw new Error(res.message || `Bilibili view failed for ${bvid} (code ${res.code})`);
    }
    const d = res.data;
    const base = this.normalizeArchive(d);
    if (!base) throw new Error(`Invalid video detail for ${bvid}`);

    const rawPages = Array.isArray(d.pages) ? (d.pages as Array<Record<string, unknown>>) : [];
    const pages = rawPages.map((p, idx) => ({
      cid: Number(p.cid ?? base.cid) || base.cid,
      page: Number(p.page ?? idx + 1) || idx + 1,
      part: String(p.part ?? `P${idx + 1}`).trim() || `P${idx + 1}`,
      durationSec: parseBiliDurationText(p.duration as number | undefined),
    }));
    const dim = d.dimension as { width?: number; height?: number } | undefined;

    return {
      ...base,
      cid: base.cid || pages[0]?.cid || 0,
      pagesCount: pages.length || base.pagesCount || 1,
      pages,
      dimension: dim?.width && dim?.height ? { width: dim.width, height: dim.height } : undefined,
    };
  }

  async getRelatedVideos(bvid: string, limit = 16): Promise<BiliVideoSummary[]> {
    const url = `https://api.bilibili.com/x/web-interface/archive/related?bvid=${encodeURIComponent(bvid)}`;
    const res = await this.requestJson<Array<Record<string, unknown>>>(url, { cacheTtlMs: 2 * 60_000 });
    if (res.code !== 0 || !Array.isArray(res.data)) return [];
    return res.data
      .map((it) => this.normalizeArchive(it))
      .filter((x): x is BiliVideoSummary => Boolean(x))
      .slice(0, limit);
  }

  async getPlayUrl(bvid: string, cid: number, qn = 120): Promise<BiliPlayUrlResult> {
    const url = await this.buildSignedUrl('https://api.bilibili.com/x/player/wbi/playurl', {
      bvid,
      cid,
      qn,
      fnver: 0,
      fnval: 4048,
      fourk: 1,
    });
    const res = await this.requestJson<BiliPlayUrlResult>(url, { cacheTtlMs: 20_000 });
    if (res.code !== 0 || !res.data) {
      throw new Error(res.message || `Bilibili playurl failed (code ${res.code})`);
    }
    return res.data;
  }

  async getProgressiveMp4Url(bvid: string, cid: number): Promise<string> {
    const url = await this.buildSignedUrl('https://api.bilibili.com/x/player/wbi/playurl', {
      bvid,
      cid,
      qn: 80,
      fnver: 0,
      fnval: 1,
      platform: 'html5',
      high_quality: 1,
    });
    const res = await this.requestJson<BiliPlayUrlResult>(url, { cacheTtlMs: 20_000 });
    const mp4 = res.data?.durl?.[0]?.url;
    if (!mp4) {
      throw new Error(res.message || '未获取到 B 站 MP4 直链');
    }
    return mp4;
  }

  async reportProgress(aid: number, cid: number, progressSec: number, force = false): Promise<void> {
    if (!this.isLoggedIn() || !this.auth.biliJct || !aid || !cid) return;
    const key = `${aid}:${cid}`;
    const now = Date.now();
    if (!force && now - (this.lastProgressReportAt.get(key) ?? 0) < 15_000) return;
    this.lastProgressReportAt.set(key, now);

    const body = new URLSearchParams({
      aid: String(aid),
      cid: String(cid),
      progress: String(Math.max(0, Math.floor(progressSec))),
      csrf: this.auth.biliJct,
    }).toString();

    await this.requestJson('https://api.bilibili.com/x/v2/history/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      timeoutMs: 8000,
    }).catch(() => {});
  }

  async getSubtitles(bvid: string, cid: number, force = false): Promise<BiliSubtitleTrack[]> {
    if (!bvid || !cid) return [];
    try {
      const url = await this.buildSignedUrl('https://api.bilibili.com/x/player/wbi/v2', {
        bvid,
        cid,
      });
      const res = await this.requestJson<{
        subtitle?: {
          subtitles?: Array<{
            id?: number | string;
            id_str?: string;
            lan?: string;
            lan_doc?: string;
            subtitle_url?: string;
            ai_type?: number;
          }>;
        };
      }>(url, force ? undefined : { cacheTtlMs: 10 * 60_000 });
      if (res.code !== 0) return [];

      const rawList = res.data?.subtitle?.subtitles ?? [];
      const tracks: BiliSubtitleTrack[] = [];
      for (const s of rawList) {
        const subUrl = normalizeBiliImageUrl(String(s.subtitle_url ?? '').trim());
        if (!subUrl) continue;
        const lan = String(s.lan ?? '').trim();
        const lanDoc = String(s.lan_doc ?? lan ?? '字幕').trim();
        const isAi = lan.toLowerCase().startsWith('ai-') || Number(s.ai_type ?? 0) > 0 || lanDoc.includes('自动');
        tracks.push({
          id: String(s.id_str ?? s.id ?? `${lan}-${tracks.length}`),
          lan,
          lanDoc,
          subtitleUrl: subUrl,
          isAi,
        });
      }

      const priority = (t: BiliSubtitleTrack): number => {
        const l = t.lan.toLowerCase();
        if (!t.isAi && l.startsWith('zh')) return 0;
        if (t.isAi && (l === 'ai-zh' || l.includes('zh'))) return 1;
        if (!t.isAi && l.startsWith('en')) return 2;
        if (t.isAi && (l === 'ai-en' || l.includes('en'))) return 3;
        return t.isAi ? 5 : 4;
      };
      tracks.sort((a, b) => priority(a) - priority(b));
      return tracks;
    } catch (err) {
      log.debug('Failed to fetch Bilibili subtitles', {
        bvid,
        cid,
        err: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async fetchSubtitleCues(bvid: string, cid: number, trackIndex = 0): Promise<BiliSubtitleCue[]> {
    let tracks = await this.getSubtitles(bvid, cid, false);
    let track = tracks[trackIndex] ?? tracks[0];
    if (!track) return [];

    const download = async (url: string) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        return await fetch(url, { headers: this.getMediaHeaders(), signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    let res = await download(track.subtitleUrl);
    if (res.status === 403 || res.status === 404) {
      tracks = await this.getSubtitles(bvid, cid, true);
      track = tracks[trackIndex] ?? tracks[0];
      if (!track) return [];
      res = await download(track.subtitleUrl);
    }
    if (!res.ok) {
      throw new Error(`Bilibili subtitle download HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      body?: Array<{ from?: number; to?: number; content?: string }>;
    };
    const body = Array.isArray(json.body) ? json.body : [];
    return body
      .map((item) => ({
        from: Number(item.from ?? 0) || 0,
        to: Number(item.to ?? 0) || 0,
        content: String(item.content ?? ''),
      }))
      .filter((c) => c.content.trim().length > 0);
  }
}
