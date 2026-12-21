import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { createLogger } from '../logger.js';
import type { Store } from '../store.js';
import { LIVE_SECTION_LIBRARY_ID, parseRoomInput, platformLabel } from './ids.js';
import { getDouyinRecommend, getDouyinRoomDetailAndStreams, searchDouyinRooms } from './sites/douyin.js';
import { getDouyuCategory, getDouyuRecommend, getDouyuRoomAndStreams, getDouyuRoomDetail, searchDouyuRooms } from './sites/douyu.js';
import { getHuyaRecommend, getHuyaRoomAndStreams, getHuyaRoomDetail, searchHuyaRooms } from './sites/huya.js';
import type {
  LiveFavorite,
  LivePersistedState,
  LivePlatform,
  LivePublicStatus,
  LiveRoomDetail,
  LiveRoomSummary,
  LiveStreamCandidate,
} from './types.js';

const log = createLogger('live');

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

const SUMMARY_CACHE_MAX = 1000;

export class LiveAggregatorClient {
  private readonly config: AppConfig;
  private readonly store: Store;
  private readonly statePath: string;
  private state: LivePersistedState;
  private summaryCache = new Map<string, LiveRoomSummary>();
  private favoritesCache: { expiresAt: number; items: LiveRoomSummary[] } | null = null;
  private streamCache = new Map<
    string,
    { expiresAt: number; data: { detail: LiveRoomDetail; streams: LiveStreamCandidate[] } }
  >();

  constructor(config: AppConfig, store: Store) {
    this.config = config;
    this.store = store;
    this.statePath = path.join(config.dataDir, 'live.json');
    const loaded = readJsonOrNull<Partial<LivePersistedState>>(this.statePath);
    this.state = {
      enabled: Boolean(loaded?.enabled ?? config.enableLive),
      favorites: Array.isArray(loaded?.favorites) ? loaded.favorites : [],
      douyinCookie: loaded?.douyinCookie,
      updatedAt: loaded?.updatedAt,
    };
  }

  private saveState(): void {
    this.state.updatedAt = new Date().toISOString();
    atomicWriteJsonSecure(this.statePath, this.state);
  }

  private rememberSummary(room: LiveRoomSummary): LiveRoomSummary {
    const key = `${room.platform}:${room.roomId}`;
    if (this.summaryCache.has(key)) this.summaryCache.delete(key);
    this.summaryCache.set(key, room);
    while (this.summaryCache.size > SUMMARY_CACHE_MAX) {
      const oldest = this.summaryCache.keys().next().value;
      if (oldest === undefined) break;
      this.summaryCache.delete(oldest);
    }
    return room;
  }

  getCachedSummary(platform: LivePlatform, roomId: string): LiveRoomSummary | undefined {
    return this.summaryCache.get(`${platform}:${roomId}`);
  }

  isActive(): boolean {
    return Boolean(this.config.enableLive || this.state.enabled || this.state.favorites.length > 0);
  }

  syncSection(): void {
    const desired = this.isActive()
      ? [
          {
            libraryId: LIVE_SECTION_LIBRARY_ID,
            type: 'movie' as const,
            title: this.config.liveSectionName,
            sourceName: 'SimpleLive (斗鱼/虎牙/抖音)',
            isSplit: false,
          },
        ]
      : [];
    this.store.syncProviderSections('live', desired);
  }

  initialize(): void {
    this.syncSection();
    if (this.isActive()) {
      log.info('Live streaming aggregator initialized', {
        enabled: true,
        favorites: this.state.favorites.length,
        hasDouyinCookie: Boolean(this.state.douyinCookie),
      });
    }
  }

  getPublicStatus(): LivePublicStatus {
    const sec = this.store.getSections().find((s) => s.provider === 'live' || s.libraryId === LIVE_SECTION_LIBRARY_ID);
    return {
      enabled: this.isActive(),
      configEnabled: this.config.enableLive,
      favoriteCount: this.state.favorites.length,
      hasDouyinCookie: Boolean(this.state.douyinCookie),
      sectionId: sec?.sectionId,
      updatedAt: this.state.updatedAt,
    };
  }

  setEnabled(enabled: boolean): LivePublicStatus {
    this.state.enabled = enabled;
    this.saveState();
    this.syncSection();
    return this.getPublicStatus();
  }

  setDouyinCookie(rawCookie: string): LivePublicStatus {
    const clean = rawCookie.trim();
    this.state.douyinCookie = clean || undefined;
    this.saveState();
    return this.getPublicStatus();
  }

  getFavorites(): LiveFavorite[] {
    return [...this.state.favorites];
  }

  async addFavorite(
    rawInput: string,
    fallbackPlatform?: LivePlatform,
    note?: string,
  ): Promise<{ favorite: LiveFavorite; detail: LiveRoomDetail }> {
    const parsed = parseRoomInput(rawInput, fallbackPlatform);
    if (!parsed) {
      throw new Error('无法识别房间号或直播间链接');
    }
    const detail = await this.getRoomDetail(parsed.platform, parsed.roomId);
    const fav: LiveFavorite = {
      platform: detail.platform,
      roomId: detail.roomId,
      note: note?.trim() || detail.userName,
      addedAt: new Date().toISOString(),
    };
    const existsIdx = this.state.favorites.findIndex(
      (f) => f.platform === fav.platform && f.roomId === fav.roomId,
    );
    if (existsIdx >= 0) {
      this.state.favorites[existsIdx] = fav;
    } else {
      this.state.favorites.push(fav);
    }
    this.state.enabled = true;
    this.favoritesCache = null;
    this.saveState();
    this.syncSection();
    return { favorite: fav, detail };
  }

  removeFavorite(platform: LivePlatform, roomId: string): boolean {
    const before = this.state.favorites.length;
    this.state.favorites = this.state.favorites.filter(
      (f) => !(f.platform === platform && f.roomId === roomId),
    );
    if (this.state.favorites.length === before) return false;
    this.favoritesCache = null;
    this.saveState();
    this.syncSection();
    return true;
  }

  async getLiveFavoritesWithStatus(): Promise<Array<LiveFavorite & { detail?: LiveRoomDetail; error?: string }>> {
    const favs = this.getFavorites();
    const settled = await Promise.allSettled(favs.map((f) => this.getRoomDetail(f.platform, f.roomId)));
    return favs.map((f, i) => {
      const s = settled[i];
      if (s.status === 'fulfilled') return { ...f, detail: s.value };
      return { ...f, error: s.reason instanceof Error ? s.reason.message : String(s.reason) };
    });
  }

  async getLiveFavorites(force = false): Promise<LiveRoomSummary[]> {
    if (!force && this.favoritesCache && Date.now() < this.favoritesCache.expiresAt) {
      return this.favoritesCache.items;
    }
    const rows = await this.getLiveFavoritesWithStatus();
    const items: LiveRoomSummary[] = rows
      .map((r): LiveRoomSummary => {
        if (r.detail) return this.rememberSummary(r.detail);
        return this.rememberSummary({
          platform: r.platform,
          roomId: r.roomId,
          title: `${platformLabel(r.platform)} ${r.roomId}（状态获取失败）`,
          userName: r.note || r.roomId,
          cover: '',
          online: 0,
          status: false,
        });
      })
      .sort((a, b) => Number(Boolean(b.status)) - Number(Boolean(a.status)) || b.online - a.online);
    this.favoritesCache = { expiresAt: Date.now() + 15_000, items };
    return items;
  }

  async getRecommend(platform: LivePlatform, page = 1, limit = 20): Promise<LiveRoomSummary[]> {
    let items: LiveRoomSummary[];
    if (platform === 'douyu') {
      items = await getDouyuRecommend(page, limit);
    } else if (platform === 'huya') {
      items = await getHuyaRecommend(page, limit);
    } else {
      items = await getDouyinRecommend(page, limit, this.state.douyinCookie);
    }
    return items.map((r) => this.rememberSummary(r));
  }

  async getCombinedRecommend(page = 1, limit = 24): Promise<LiveRoomSummary[]> {
    const per = Math.max(4, Math.ceil(limit / 3));
    const [dy, hy, dyin] = await Promise.allSettled([
      this.getRecommend('douyu', page, per),
      this.getRecommend('huya', page, per),
      this.getRecommend('douyin', page, per),
    ]);
    const lists = [
      dy.status === 'fulfilled' ? dy.value : [],
      hy.status === 'fulfilled' ? hy.value : [],
      dyin.status === 'fulfilled' ? dyin.value : [],
    ];
    // Round-robin interleave across platforms
    const out: LiveRoomSummary[] = [];
    const maxLen = Math.max(...lists.map((l) => l.length), 0);
    for (let i = 0; i < maxLen && out.length < limit; i++) {
      for (const l of lists) {
        if (i < l.length && out.length < limit) out.push(l[i]);
      }
    }
    return out;
  }

  async getCategory(rawCatKey: string, page = 1, limit = 20): Promise<LiveRoomSummary[]> {
    const key = rawCatKey.startsWith('live_') ? rawCatKey.slice(5) : rawCatKey;
    let items: LiveRoomSummary[];
    switch (key) {
      case 'favorites':
        return this.getLiveFavorites(true);
      case 'douyu':
        return this.getRecommend('douyu', page, limit);
      case 'huya':
        return this.getRecommend('huya', page, limit);
      case 'douyin':
        return this.getRecommend('douyin', page, limit);
      case 'douyu_lol':
        items = await getDouyuCategory('1', page, limit);
        break;
      case 'douyu_hs':
        items = await getDouyuCategory('2', page, limit);
        break;
      case 'huya_lol':
        items = await getHuyaRecommend(page, limit, '1');
        break;
      case 'huya_wzry':
        items = await getHuyaRecommend(page, limit, '2336');
        break;
      case 'huya_console':
        items = await getHuyaRecommend(page, limit, '100023');
        break;
      case 'douyin_game':
        items = await getDouyinRecommend(page, limit, this.state.douyinCookie, '720', '1');
        break;
      default:
        return this.getCombinedRecommend(page, limit);
    }
    return items.map((r) => this.rememberSummary(r));
  }

  async searchAll(keyword: string, limit = 20): Promise<LiveRoomSummary[]> {
    const q = keyword.trim();
    if (!q) return [];

    // Direct room input (e.g. douyu:100 or full URL)
    const direct = parseRoomInput(q);
    if (direct && (q.includes(':') || q.includes('http') || q.includes('.com/'))) {
      try {
        const detail = await this.getRoomDetail(direct.platform, direct.roomId);
        return [this.rememberSummary(detail)];
      } catch {
        // fall through to keyword search
      }
    }

    const per = Math.max(4, Math.ceil(limit / 3));
    const [dy, hy, dyin] = await Promise.allSettled([
      searchDouyuRooms(q, per),
      searchHuyaRooms(q, per),
      searchDouyinRooms(q, per, this.state.douyinCookie),
    ]);
    const out: LiveRoomSummary[] = [
      ...(dy.status === 'fulfilled' ? dy.value : []),
      ...(hy.status === 'fulfilled' ? hy.value : []),
      ...(dyin.status === 'fulfilled' ? dyin.value : []),
    ];
    return out.map((r) => this.rememberSummary(r)).slice(0, limit);
  }

  async searchByPlatform(platform: LivePlatform | 'all', keyword: string, limit = 20): Promise<LiveRoomSummary[]> {
    if (platform === 'all') {
      return this.searchAll(keyword, limit);
    }
    const q = keyword.trim();
    if (!q) return [];
    let items: LiveRoomSummary[];
    if (platform === 'douyu') {
      items = await searchDouyuRooms(q, limit);
    } else if (platform === 'huya') {
      items = await searchHuyaRooms(q, limit);
    } else {
      items = await searchDouyinRooms(q, limit, this.state.douyinCookie);
    }
    return items.map((r) => this.rememberSummary(r)).slice(0, limit);
  }

  async getRoomDetail(platform: LivePlatform, roomId: string): Promise<LiveRoomDetail> {
    const cacheKey = `${platform}:${roomId}`;
    const cached = this.streamCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data.detail;
    }
    let detail: LiveRoomDetail;
    if (platform === 'douyu') {
      detail = await getDouyuRoomDetail(roomId);
    } else if (platform === 'huya') {
      detail = await getHuyaRoomDetail(roomId);
    } else {
      detail = (await getDouyinRoomDetailAndStreams(roomId, this.state.douyinCookie)).detail;
    }
    this.rememberSummary(detail);
    return detail;
  }

  prefetchStreams(platform: LivePlatform, roomId: string): void {
    void this.resolveStreams(platform, roomId).catch(() => {});
  }

  async resolveStreams(
    platform: LivePlatform,
    roomId: string,
  ): Promise<{ detail: LiveRoomDetail; streams: LiveStreamCandidate[] }> {
    const cacheKey = `${platform}:${roomId}`;
    const cached = this.streamCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }
    let res: { detail: LiveRoomDetail; streams: LiveStreamCandidate[] };
    if (platform === 'douyu') {
      res = await getDouyuRoomAndStreams(roomId);
    } else if (platform === 'huya') {
      res = await getHuyaRoomAndStreams(roomId);
    } else {
      res = await getDouyinRoomDetailAndStreams(roomId, this.state.douyinCookie);
    }
    this.rememberSummary(res.detail);
    if (res.streams.length > 0) {
      if (this.streamCache.size >= 100) {
        const oldest = this.streamCache.keys().next().value;
        if (oldest !== undefined) this.streamCache.delete(oldest);
      }
      this.streamCache.set(cacheKey, { expiresAt: Date.now() + 20_000, data: res });
    }
    return res;
  }
}
