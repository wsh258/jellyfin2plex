import type { AppConfig } from '../config.js';
import { createLogger } from '../logger.js';
import type { SectionType, Store, VirtualSection } from '../store.js';
import type { JellyfinItem, JellyfinItemsResponse, JellyfinSystemInfo, JellyfinUser } from './types.js';

const log = createLogger('jellyfin-client');

export const ITEM_FIELDS = [
  'MediaSources',
  'MediaStreams',
  'Overview',
  'Genres',
  'People',
  'Studios',
  'ProviderIds',
  'DateCreated',
  'PremiereDate',
  'Path',
  'Taglines',
  'OfficialRating',
  'CommunityRating',
  'ChildCount',
  'RecursiveItemCount',
  'OriginalTitle',
  'SortName',
  'BasicSyncInfo',
].join(',');

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

// Jellyfin's default limits on what counts as partly watched, in percent of the running time.
const MIN_RESUME_PCT = 5;
const MAX_RESUME_PCT = 90;

export class JellyfinClient {
  readonly baseUrl: string;
  readonly apiKey: string;
  private readonly config: AppConfig;
  private readonly store: Store;
  private userId: string | null = null;
  private userName: string | null = null;
  private systemInfo: JellyfinSystemInfo | null = null;
  private cache = new Map<string, CacheEntry<unknown>>();
  private sectionsRefreshPromise: Promise<VirtualSection[]> | null = null;
  private sectionsLastRefresh = 0;

  constructor(config: AppConfig, store: Store) {
    this.config = config;
    this.store = store;
    this.baseUrl = config.jellyfinUrl;
    this.apiKey = config.jellyfinApiKey;
  }

  getResolvedUser(): { id: string | null; name: string | null } {
    return { id: this.userId, name: this.userName };
  }

  getCachedSystemInfo(): JellyfinSystemInfo | null {
    return this.systemInfo;
  }

  private getCached<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  private setCached<T>(key: string, value: T, ttlMs: number): T {
    if (this.cache.size > 500) {
      const now = Date.now();
      for (const [k, v] of this.cache) {
        if (now > v.expiresAt) this.cache.delete(k);
      }
    }
    this.cache.set(key, { expiresAt: Date.now() + ttlMs, value });
    return value;
  }

  invalidateCache(prefix?: string): void {
    if (!prefix) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      'X-Emby-Token': this.apiKey,
      Authorization: `MediaBrowser Client="Jellyfin2Plex", Device="Server", DeviceId="jellyfin2plex", Version="1.0.0", Token="${this.apiKey}"`,
      ...extra,
    };
  }

  buildUrl(path: string, params?: Record<string, string | number | boolean | undefined>, includeApiKey = false): string {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    if (includeApiKey) {
      qs.set('api_key', this.apiKey);
    }
    const q = qs.toString();
    return `${this.baseUrl}${path}${q ? `?${q}` : ''}`;
  }

  async requestJson<T>(
    path: string,
    opts?: {
      method?: string;
      params?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      timeoutMs?: number;
      cacheTtlMs?: number;
    },
  ): Promise<T> {
    const method = opts?.method ?? 'GET';
    const url = this.buildUrl(path, opts?.params, false);
    if (method === 'GET' && opts?.cacheTtlMs) {
      const cached = this.getCached<T>(url);
      if (cached !== undefined) return cached;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 15_000);
    try {
      const res = await fetch(url, {
        method,
        headers: this.authHeaders(
          opts?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        ),
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Jellyfin ${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      if (res.status === 204) {
        return undefined as T;
      }
      const text = await res.text();
      if (!text) return undefined as T;
      const data = JSON.parse(text) as T;
      if (method === 'GET' && opts?.cacheTtlMs) {
        this.setCached(url, data, opts.cacheTtlMs);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize(): Promise<void> {
    if (!this.baseUrl || !this.apiKey) {
      throw new Error('JELLYFIN_URL and JELLYFIN_API_KEY must be configured');
    }
    this.systemInfo = await this.requestJson<JellyfinSystemInfo>('/System/Info', { timeoutMs: 8000 });
    await this.ensureUserId();
    await this.refreshSections(true);
    log.info('Connected to Jellyfin', {
      serverName: this.systemInfo.ServerName,
      version: this.systemInfo.Version,
      user: this.userName,
      sections: this.store.getSections().map((s) => `${s.sectionId}:${s.title}(${s.type})`),
    });
  }

  async getSystemInfo(force = false): Promise<JellyfinSystemInfo> {
    if (!force && this.systemInfo) return this.systemInfo;
    this.systemInfo = await this.requestJson<JellyfinSystemInfo>('/System/Info', { cacheTtlMs: 30_000 });
    return this.systemInfo;
  }

  async ensureUserId(): Promise<string> {
    if (this.userId) return this.userId;
    if (this.config.jellyfinUserId) {
      this.userId = this.config.jellyfinUserId;
      this.userName = this.config.jellyfinUsername ?? this.userId;
      return this.userId;
    }
    const users = await this.requestJson<JellyfinUser[]>('/Users', { cacheTtlMs: 60_000 });
    if (!users || users.length === 0) {
      throw new Error('No users found on Jellyfin server');
    }
    let chosen: JellyfinUser | undefined;
    if (this.config.jellyfinUsername) {
      chosen = users.find((u) => u.Name.toLowerCase() === this.config.jellyfinUsername!.toLowerCase());
    }
    if (!chosen) {
      chosen = users.find((u) => u.Policy?.IsAdministrator) ?? users[0];
    }
    this.userId = chosen.Id;
    this.userName = chosen.Name;
    return this.userId;
  }

  async refreshSections(force = false): Promise<VirtualSection[]> {
    const existing = this.store.getSections();
    if (!force && existing.length > 0 && Date.now() - this.sectionsLastRefresh < 60_000) {
      return existing;
    }
    if (this.sectionsRefreshPromise) {
      return this.sectionsRefreshPromise;
    }
    this.sectionsRefreshPromise = this.discoverSections().finally(() => {
      this.sectionsRefreshPromise = null;
    });
    return this.sectionsRefreshPromise;
  }

  private async discoverSections(): Promise<VirtualSection[]> {
    const uid = await this.ensureUserId();
    const viewsResp = await this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Views`, {
      cacheTtlMs: 30_000,
    });
    const desired: Array<{
      libraryId: string;
      type: SectionType;
      title: string;
      sourceName: string;
      isSplit: boolean;
    }> = [];

    for (const view of viewsResp.Items ?? []) {
      const ct = (view.CollectionType ?? '').toLowerCase();
      if (ct === 'movies') {
        desired.push({
          libraryId: view.Id,
          type: 'movie',
          title: view.Name,
          sourceName: view.Name,
          isSplit: false,
        });
      } else if (ct === 'tvshows') {
        desired.push({
          libraryId: view.Id,
          type: 'show',
          title: view.Name,
          sourceName: view.Name,
          isSplit: false,
        });
      } else if (ct === 'music' || ct === 'books' || ct === 'playlists' || ct === 'boxsets' || ct === 'livetv') {
        continue;
      } else {
        // Mixed / null CollectionType library (e.g., Jellyfin mixed folder containing Movies + Series).
        const [movieRes, seriesRes] = await Promise.all([
          this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Items`, {
            params: { ParentId: view.Id, Recursive: true, IncludeItemTypes: 'Movie', Limit: 0 },
            cacheTtlMs: 30_000,
          }),
          this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Items`, {
            params: { ParentId: view.Id, Recursive: true, IncludeItemTypes: 'Series', Limit: 0 },
            cacheTtlMs: 30_000,
          }),
        ]);
        const movieCount = movieRes.TotalRecordCount ?? 0;
        const seriesCount = seriesRes.TotalRecordCount ?? 0;

        if (seriesCount > 0 && movieCount > 0) {
          desired.push({
            libraryId: view.Id,
            type: 'show',
            title: `${view.Name} (剧集)`,
            sourceName: view.Name,
            isSplit: true,
          });
          desired.push({
            libraryId: view.Id,
            type: 'movie',
            title: `${view.Name} (电影)`,
            sourceName: view.Name,
            isSplit: true,
          });
        } else if (seriesCount > 0) {
          desired.push({
            libraryId: view.Id,
            type: 'show',
            title: view.Name,
            sourceName: view.Name,
            isSplit: false,
          });
        } else if (movieCount > 0) {
          desired.push({
            libraryId: view.Id,
            type: 'movie',
            title: view.Name,
            sourceName: view.Name,
            isSplit: false,
          });
        }
      }
    }

    this.sectionsLastRefresh = Date.now();
    return this.store.syncProviderSections('jellyfin', desired);
  }

  async getSectionItems(
    section: VirtualSection,
    opts?: {
      startIndex?: number;
      limit?: number;
      includeItemTypes?: string;
      sortBy?: string;
      sortOrder?: 'Ascending' | 'Descending';
      genres?: string;
      years?: string;
      nameStartsWith?: string;
      isPlayed?: boolean;
      filters?: string;
      searchTerm?: string;
      cacheTtlMs?: number;
    },
  ): Promise<JellyfinItemsResponse> {
    const uid = await this.ensureUserId();
    const defaultType = section.type === 'show' ? 'Series' : 'Movie';
    return this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Items`, {
      params: {
        ParentId: section.libraryId,
        Recursive: true,
        IncludeItemTypes: opts?.includeItemTypes ?? defaultType,
        Fields: ITEM_FIELDS,
        StartIndex: opts?.startIndex,
        Limit: opts?.limit,
        SortBy: opts?.sortBy,
        SortOrder: opts?.sortOrder,
        Genres: opts?.genres,
        Years: opts?.years,
        NameStartsWith: opts?.nameStartsWith,
        IsPlayed: opts?.isPlayed,
        Filters: opts?.filters,
        SearchTerm: opts?.searchTerm,
      },
      cacheTtlMs: opts?.cacheTtlMs ?? 15_000,
    });
  }

  async getLatestItems(section: VirtualSection, limit = 20): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const includeItemTypes = section.type === 'show' ? 'Series,Episode' : 'Movie';
    try {
      const items = await this.requestJson<JellyfinItem[]>(`/Users/${uid}/Items/Latest`, {
        params: {
          ParentId: section.libraryId,
          IncludeItemTypes: includeItemTypes,
          Fields: ITEM_FIELDS,
          Limit: limit,
          GroupItems: false,
        },
        cacheTtlMs: 15_000,
      });
      if (Array.isArray(items) && items.length > 0) {
        return items;
      }
    } catch {
      // fall through to recursive sort query
    }
    const res = await this.getSectionItems(section, {
      includeItemTypes: section.type === 'show' ? 'Episode' : 'Movie',
      sortBy: 'DateCreated,SortName',
      sortOrder: 'Descending',
      limit,
      cacheTtlMs: 15_000,
    });
    return res.Items ?? [];
  }

  async getItem(itemId: string): Promise<JellyfinItem> {
    const uid = await this.ensureUserId();
    return this.requestJson<JellyfinItem>(`/Users/${uid}/Items/${encodeURIComponent(itemId)}`, {
      params: { Fields: ITEM_FIELDS },
      cacheTtlMs: 10_000,
    });
  }

  async getItemsByParent(parentId: string, includeItemTypes?: string): Promise<JellyfinItemsResponse> {
    const uid = await this.ensureUserId();
    return this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Items`, {
      params: {
        ParentId: parentId,
        Recursive: includeItemTypes === 'Episode',
        IncludeItemTypes: includeItemTypes,
        Fields: ITEM_FIELDS,
        SortBy: 'ParentIndexNumber,IndexNumber,SortName',
        SortOrder: 'Ascending',
      },
      cacheTtlMs: 15_000,
    });
  }

  async getSeasons(seriesId: string): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const res = await this.requestJson<JellyfinItemsResponse>(`/Shows/${encodeURIComponent(seriesId)}/Seasons`, {
      params: { UserId: uid, Fields: ITEM_FIELDS },
      cacheTtlMs: 20_000,
    });
    return res.Items ?? [];
  }

  async getEpisodes(seriesId: string, seasonId?: string): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const res = await this.requestJson<JellyfinItemsResponse>(`/Shows/${encodeURIComponent(seriesId)}/Episodes`, {
      params: {
        UserId: uid,
        SeasonId: seasonId,
        Fields: ITEM_FIELDS,
      },
      cacheTtlMs: 20_000,
    });
    return res.Items ?? [];
  }

  async getResumeItems(parentId?: string, mediaTypes = 'Video', limit = 20): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const res = await this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Items/Resume`, {
      params: {
        ParentId: parentId,
        MediaTypes: mediaTypes,
        Fields: ITEM_FIELDS,
        Limit: limit,
        Recursive: true,
      },
      cacheTtlMs: 5_000,
    });
    return res.Items ?? [];
  }

  async getNextUpItems(parentId?: string, seriesId?: string, limit = 20): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const res = await this.requestJson<JellyfinItemsResponse>('/Shows/NextUp', {
      params: {
        UserId: uid,
        ParentId: parentId,
        SeriesId: seriesId,
        Fields: ITEM_FIELDS,
        Limit: limit,
      },
      cacheTtlMs: 5_000,
    });
    return res.Items ?? [];
  }

  async getSimilarItems(itemId: string, limit = 16): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    try {
      const res = await this.requestJson<JellyfinItemsResponse>(`/Items/${encodeURIComponent(itemId)}/Similar`, {
        params: { UserId: uid, Limit: limit, Fields: ITEM_FIELDS },
        cacheTtlMs: 60_000,
      });
      return res.Items ?? [];
    } catch {
      return [];
    }
  }

  async getGenres(section: VirtualSection): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const res = await this.requestJson<JellyfinItemsResponse>('/Genres', {
      params: {
        UserId: uid,
        ParentId: section.libraryId,
        IncludeItemTypes: section.type === 'show' ? 'Series' : 'Movie',
        Recursive: true,
      },
      cacheTtlMs: 60_000,
    });
    return res.Items ?? [];
  }

  async searchItems(query: string, includeItemTypes = 'Movie,Series,Episode', limit = 25): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    const res = await this.requestJson<JellyfinItemsResponse>(`/Users/${uid}/Items`, {
      params: {
        SearchTerm: query,
        Recursive: true,
        IncludeItemTypes: includeItemTypes,
        Fields: ITEM_FIELDS,
        Limit: limit,
      },
      cacheTtlMs: 10_000,
    });
    return res.Items ?? [];
  }

  async getAncestors(itemId: string): Promise<JellyfinItem[]> {
    const uid = await this.ensureUserId();
    try {
      return await this.requestJson<JellyfinItem[]>(`/Items/${encodeURIComponent(itemId)}/Ancestors`, {
        params: { UserId: uid },
        cacheTtlMs: 60_000,
      });
    } catch {
      return [];
    }
  }

  async findSectionForItem(item: JellyfinItem): Promise<VirtualSection | undefined> {
    const sections = await this.refreshSections(false);
    const wantedType: SectionType = item.Type === 'Movie' ? 'movie' : 'show';

    if (item.ParentId) {
      const direct = sections.find((s) => s.libraryId.toLowerCase() === item.ParentId!.toLowerCase() && s.type === wantedType);
      if (direct) return direct;
    }

    const ancestors = await this.getAncestors(item.Id);
    for (const anc of ancestors) {
      const match = sections.find((s) => s.libraryId.toLowerCase() === anc.Id.toLowerCase() && s.type === wantedType);
      if (match) return match;
    }
    return sections.find((s) => s.type === wantedType) ?? sections[0];
  }

  async reportPlaybackProgress(
    itemId: string,
    mediaSourceId: string,
    positionTicks: number,
    isPaused: boolean,
    playSessionId?: string,
  ): Promise<void> {
    await this.requestJson('/Sessions/Playing/Progress', {
      method: 'POST',
      body: {
        ItemId: itemId,
        MediaSourceId: mediaSourceId,
        PositionTicks: Math.max(0, Math.round(positionTicks)),
        IsPaused: isPaused,
        PlaySessionId: playSessionId,
      },
    });
    await this.saveResumePosition(itemId, positionTicks, false);
    this.invalidateCache(`${this.baseUrl}/Users/`);
    this.invalidateCache(`${this.baseUrl}/Shows/NextUp`);
  }

  async reportPlaybackStart(itemId: string, mediaSourceId: string, playSessionId?: string): Promise<void> {
    await this.requestJson('/Sessions/Playing', {
      method: 'POST',
      body: {
        ItemId: itemId,
        MediaSourceId: mediaSourceId,
        PlaySessionId: playSessionId,
      },
    });
  }

  async reportPlaybackStopped(itemId: string, mediaSourceId: string, positionTicks: number, playSessionId?: string): Promise<void> {
    await this.requestJson('/Sessions/Playing/Stopped', {
      method: 'POST',
      body: {
        ItemId: itemId,
        MediaSourceId: mediaSourceId,
        PositionTicks: Math.max(0, Math.round(positionTicks)),
        PlaySessionId: playSessionId,
      },
    });
    await this.saveResumePosition(itemId, positionTicks, true);
    this.invalidateCache(`${this.baseUrl}/Users/`);
    this.invalidateCache(`${this.baseUrl}/Shows/NextUp`);
  }

  /**
   * Jellyfin accepts the playback reports above but records them against no user when they are made with
   * an API key, so the mapped user's resume position has to be written directly.
   */
  private async saveResumePosition(itemId: string, positionTicks: number, stopped: boolean): Promise<void> {
    const runTime = (await this.getItem(itemId)).RunTimeTicks;
    const percent = runTime ? (positionTicks / runTime) * 100 : undefined;
    const tooEarly = percent !== undefined && percent < MIN_RESUME_PCT;
    const nearlyOver = percent !== undefined && percent > MAX_RESUME_PCT;
    // While playing, the first and last moments leave what is stored alone.
    if (!stopped && (tooEarly || nearlyOver)) return;
    if (nearlyOver) {
      await this.markPlayed(itemId, true);
      return;
    }
    const uid = await this.ensureUserId();
    await this.requestJson(`/UserItems/${encodeURIComponent(itemId)}/UserData`, {
      method: 'POST',
      params: { userId: uid },
      body: {
        PlaybackPositionTicks: tooEarly ? 0 : Math.max(0, Math.round(positionTicks)),
        LastPlayedDate: new Date().toISOString(),
      },
    });
  }

  async markPlayed(itemId: string, played: boolean): Promise<void> {
    const uid = await this.ensureUserId();
    await this.requestJson(`/Users/${uid}/PlayedItems/${encodeURIComponent(itemId)}`, {
      method: played ? 'POST' : 'DELETE',
    });
    this.invalidateCache(`${this.baseUrl}/Users/`);
    this.invalidateCache(`${this.baseUrl}/Shows/NextUp`);
  }

  async stopActiveEncoding(deviceId: string, playSessionId?: string): Promise<void> {
    try {
      await this.requestJson('/Videos/ActiveEncodings', {
        method: 'DELETE',
        params: {
          DeviceId: deviceId,
          PlaySessionId: playSessionId,
        },
        timeoutMs: 5000,
      });
    } catch {
      // ignore if session doesn't exist
    }
  }
}
