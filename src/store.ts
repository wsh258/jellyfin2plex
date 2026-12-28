import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssSubtitleMode } from './config.js';
import { createLogger, redactText } from './logger.js';
import { ensurePrivateDir, tightenDataFiles, writePrivateFile } from './secureFile.js';

const log = createLogger('store');

export interface OwnerToken {
  token: string;
  /** When plex.tv last confirmed it (ms since the epoch); 0 if that is not known. */
  verifiedAt: number;
}

export interface PersistentState {
  machineIdentifier: string;
  clientIdentifier: string;
  plexToken?: string;
  ownerId?: number;
  ownerUsername?: string;
  ownerEmail?: string;
  ownerTitle?: string;
  ownerThumb?: string;
  claimed: boolean;
  certHash?: string;
  certSubject?: string;
  certUpdatedAt?: string;
  certNotAfter?: string;
  lastCsrAttemptAt?: string;
  lastCsrError?: string;
  /** The access list synced from plex.tv. It may include people the server is shared with. */
  sharedTokens: string[];
  /** Tokens which plex.tv has confirmed belong to the owner. */
  ownerTokens: OwnerToken[];
  assSubtitleMode?: AssSubtitleMode;
}

export type SectionType = 'movie' | 'show';
export type SectionProvider = 'jellyfin';

export interface VirtualSection {
  sectionId: number;
  libraryId: string;
  type: SectionType;
  title: string;
  uuid: string;
  sourceName: string;
  isSplit: boolean;
  provider?: SectionProvider;
}

export interface TrackSelection {
  audioStreamIndex?: number;
  subtitleStreamIndex?: number; // -1 means disabled/none
}

export interface IdMapData {
  nextRatingKey: number;
  jfToKey: Record<string, number>;
  keyToJf: Record<string, string>;
  sections: VirtualSection[];
  nextSectionId: number;
  trackSelections: Record<string, TrackSelection>;
}

/** Earlier versions stored the bare tokens; those are due for checking. */
function loadOwnerTokens(raw: unknown): OwnerToken[] {
  if (!Array.isArray(raw)) return [];
  const byToken = new Map<string, OwnerToken>();
  for (const entry of raw as unknown[]) {
    const { token, verifiedAt } = (typeof entry === 'string' ? { token: entry } : (entry ?? {})) as Partial<OwnerToken>;
    if (typeof token !== 'string' || !token) continue;
    byToken.set(token, { token, verifiedAt: Number.isFinite(verifiedAt) ? (verifiedAt as number) : 0 });
  }
  return Array.from(byToken.values());
}

function atomicWriteJson(filePath: string, data: unknown): void {
  ensurePrivateDir(path.dirname(filePath));
  writePrivateFile(filePath, JSON.stringify(data, null, 2));
}

function readJsonOrNull<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function deterministicUuid(seed: string): string {
  const hash = crypto.createHash('sha1').update(seed).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

export class Store {
  readonly dataDir: string;
  readonly statePath: string;
  readonly idMapPath: string;
  readonly certPath: string;
  readonly keyPath: string;

  private state: PersistentState;
  private idMap: IdMapData;
  private saveTimer: NodeJS.Timeout | null = null;
  private idMapDirty = false;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    ensurePrivateDir(dataDir);
    tightenDataFiles(dataDir);
    this.statePath = path.join(dataDir, 'state.json');
    this.idMapPath = path.join(dataDir, 'idmap.json');
    this.certPath = path.join(dataDir, 'plex.crt');
    this.keyPath = path.join(dataDir, 'plex.key');

    const loadedState = readJsonOrNull<Partial<PersistentState>>(this.statePath);
    this.state = {
      machineIdentifier: loadedState?.machineIdentifier || crypto.randomBytes(20).toString('hex'),
      clientIdentifier: loadedState?.clientIdentifier || crypto.randomUUID(),
      plexToken: loadedState?.plexToken,
      ownerId: loadedState?.ownerId,
      ownerUsername: loadedState?.ownerUsername,
      ownerEmail: loadedState?.ownerEmail,
      ownerTitle: loadedState?.ownerTitle,
      ownerThumb: loadedState?.ownerThumb,
      claimed: Boolean(loadedState?.claimed && loadedState?.plexToken),
      certHash: loadedState?.certHash,
      certSubject: loadedState?.certSubject,
      certUpdatedAt: loadedState?.certUpdatedAt,
      certNotAfter: loadedState?.certNotAfter,
      lastCsrAttemptAt: loadedState?.lastCsrAttemptAt,
      // Earlier versions stored the error text unredacted.
      lastCsrError: loadedState?.lastCsrError && redactText(loadedState.lastCsrError),
      sharedTokens: Array.isArray(loadedState?.sharedTokens) ? loadedState.sharedTokens : [],
      ownerTokens: loadOwnerTokens(loadedState?.ownerTokens),
      assSubtitleMode:
        loadedState?.assSubtitleMode === 'burn' || loadedState?.assSubtitleMode === 'sidecar'
          ? loadedState.assSubtitleMode
          : undefined,
    };
    if (
      !loadedState?.machineIdentifier ||
      !loadedState?.clientIdentifier ||
      loadedState.lastCsrError !== this.state.lastCsrError
    ) {
      this.saveState();
    }

    const loadedMap = readJsonOrNull<Partial<IdMapData>>(this.idMapPath);
    this.idMap = {
      nextRatingKey:
        typeof loadedMap?.nextRatingKey === 'number' && loadedMap.nextRatingKey >= 10000
          ? loadedMap.nextRatingKey
          : 10000,
      jfToKey: loadedMap?.jfToKey && typeof loadedMap.jfToKey === 'object' ? loadedMap.jfToKey : {},
      keyToJf: loadedMap?.keyToJf && typeof loadedMap.keyToJf === 'object' ? loadedMap.keyToJf : {},
      // Drop non-Jellyfin sections persisted by earlier versions, or clients would still list them.
      sections: Array.isArray(loadedMap?.sections)
        ? loadedMap.sections.filter((s) => (s.provider ?? 'jellyfin') === 'jellyfin')
        : [],
      nextSectionId:
        typeof loadedMap?.nextSectionId === 'number' && loadedMap.nextSectionId >= 1
          ? loadedMap.nextSectionId
          : 1,
      trackSelections:
        loadedMap?.trackSelections && typeof loadedMap.trackSelections === 'object'
          ? loadedMap.trackSelections
          : {},
    };
  }

  getState(): PersistentState {
    return this.state;
  }

  updateState(patch: Partial<PersistentState>): PersistentState {
    this.state = { ...this.state, ...patch };
    this.saveState();
    return this.state;
  }

  saveState(): void {
    atomicWriteJson(this.statePath, this.state);
  }

  saveCert(certPem: string, keyPem: string): void {
    const tmpCert = `${this.certPath}.tmp`;
    const tmpKey = `${this.keyPath}.tmp`;
    fs.writeFileSync(tmpCert, certPem, { encoding: 'utf8', mode: 0o644 });
    writePrivateFile(this.keyPath, keyPem, tmpKey);
    fs.renameSync(tmpCert, this.certPath);
  }

  loadCert(): { certPem: string; keyPem: string } | null {
    if (!fs.existsSync(this.certPath) || !fs.existsSync(this.keyPath)) return null;
    try {
      const certPem = fs.readFileSync(this.certPath, 'utf8');
      const keyPem = fs.readFileSync(this.keyPath, 'utf8');
      if (!certPem.includes('BEGIN CERTIFICATE') || !keyPem.includes('PRIVATE KEY')) {
        return null;
      }
      return { certPem, keyPem };
    } catch {
      return null;
    }
  }

  private normalizeItemId(rawId: string): string {
    return /^[0-9a-f]{32}$/i.test(rawId) ? rawId.toLowerCase() : rawId;
  }

  getOrAssignRatingKey(rawId: string): number {
    const normalized = this.normalizeItemId(rawId);
    const existing = this.idMap.jfToKey[normalized];
    if (existing !== undefined) return existing;
    const key = this.idMap.nextRatingKey++;
    this.idMap.jfToKey[normalized] = key;
    this.idMap.keyToJf[String(key)] = normalized;
    this.scheduleIdMapSave();
    return key;
  }

  getRatingKey(rawId: string): number | undefined {
    return this.idMap.jfToKey[this.normalizeItemId(rawId)];
  }

  getJellyfinId(ratingKey: number | string): string | undefined {
    const str = String(ratingKey).trim();
    if (/^[0-9a-f]{32}$/i.test(str)) return str.toLowerCase();
    return this.idMap.keyToJf[str];
  }

  /**
   * Resolves stable section IDs for discovered virtual sections of a specific provider,
   * preserving sections belonging to all other providers.
   */
  syncProviderSections(
    provider: SectionProvider,
    desired: Array<{ libraryId: string; type: SectionType; title: string; sourceName: string; isSplit: boolean }>,
  ): VirtualSection[] {
    const otherSections = this.idMap.sections.filter((s) => (s.provider ?? 'jellyfin') !== provider);
    const mineExisting = this.idMap.sections.filter((s) => (s.provider ?? 'jellyfin') === provider);
    const existingBySignature = new Map<string, VirtualSection>();
    for (const s of mineExisting) {
      existingBySignature.set(`${s.libraryId}:${s.type}`, s);
    }

    const updatedMine: VirtualSection[] = [];
    let changed = desired.length !== mineExisting.length;

    for (const item of desired) {
      const sig = `${item.libraryId}:${item.type}`;
      const existing = existingBySignature.get(sig);
      if (existing) {
        if (
          existing.title !== item.title ||
          existing.sourceName !== item.sourceName ||
          existing.isSplit !== item.isSplit ||
          existing.provider !== provider
        ) {
          changed = true;
        }
        updatedMine.push({
          ...existing,
          title: item.title,
          sourceName: item.sourceName,
          isSplit: item.isSplit,
          provider,
        });
      } else {
        changed = true;
        const sectionId = this.idMap.nextSectionId++;
        updatedMine.push({
          sectionId,
          libraryId: item.libraryId,
          type: item.type,
          title: item.title,
          sourceName: item.sourceName,
          isSplit: item.isSplit,
          provider,
          uuid: deterministicUuid(`jellyfin2plex:${provider}:${item.libraryId}:${item.type}`),
        });
      }
    }

    const combined = [...otherSections, ...updatedMine].sort((a, b) => a.sectionId - b.sectionId);
    if (changed) {
      this.idMap.sections = combined;
      this.flushIdMap();
    }
    return this.idMap.sections;
  }

  /**
   * Resolves stable section IDs for discovered virtual sections.
   */
  syncSections(
    desired: Array<{ libraryId: string; type: SectionType; title: string; sourceName: string; isSplit: boolean }>,
  ): VirtualSection[] {
    const existingBySignature = new Map<string, VirtualSection>();
    for (const s of this.idMap.sections) {
      existingBySignature.set(`${s.libraryId}:${s.type}`, s);
    }

    const updated: VirtualSection[] = [];
    let changed = desired.length !== this.idMap.sections.length;

    for (const item of desired) {
      const sig = `${item.libraryId}:${item.type}`;
      const existing = existingBySignature.get(sig);
      if (existing) {
        if (existing.title !== item.title || existing.sourceName !== item.sourceName || existing.isSplit !== item.isSplit) {
          changed = true;
        }
        updated.push({
          ...existing,
          title: item.title,
          sourceName: item.sourceName,
          isSplit: item.isSplit,
        });
      } else {
        changed = true;
        const sectionId = this.idMap.nextSectionId++;
        updated.push({
          sectionId,
          libraryId: item.libraryId,
          type: item.type,
          title: item.title,
          sourceName: item.sourceName,
          isSplit: item.isSplit,
          uuid: deterministicUuid(`jellyfin2plex:${item.libraryId}:${item.type}`),
        });
      }
    }

    if (changed) {
      this.idMap.sections = updated;
      this.flushIdMap();
    }
    return updated;
  }

  getSections(): VirtualSection[] {
    return this.idMap.sections;
  }

  getSectionById(sectionId: number | string): VirtualSection | undefined {
    const id = Number(sectionId);
    return this.idMap.sections.find((s) => s.sectionId === id);
  }

  getSectionsByLibraryId(libraryId: string): VirtualSection[] {
    const norm = libraryId.toLowerCase();
    return this.idMap.sections.filter((s) => s.libraryId.toLowerCase() === norm);
  }

  getTrackSelection(partKey: string | number): TrackSelection {
    return this.idMap.trackSelections[String(partKey)] ?? {};
  }

  setTrackSelection(partKey: string | number, patch: TrackSelection): TrackSelection {
    const k = String(partKey);
    const next: TrackSelection = { ...(this.idMap.trackSelections[k] ?? {}) };
    if (patch.audioStreamIndex !== undefined) next.audioStreamIndex = patch.audioStreamIndex;
    if (patch.subtitleStreamIndex !== undefined) next.subtitleStreamIndex = patch.subtitleStreamIndex;
    this.idMap.trackSelections[k] = next;
    this.scheduleIdMapSave();
    return next;
  }

  private scheduleIdMapSave(): void {
    this.idMapDirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.idMapDirty) {
        try {
          this.flushIdMap();
        } catch (err) {
          // Thrown from a timer this would end the process. The next change or shutdown retries.
          this.idMapDirty = true;
          log.error('Failed to save the ID map', { err: err instanceof Error ? err.message : String(err) });
        }
      }
    }, 300);
    this.saveTimer.unref?.();
  }

  flushIdMap(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.idMapDirty = false;
    atomicWriteJson(this.idMapPath, this.idMap);
  }
}
