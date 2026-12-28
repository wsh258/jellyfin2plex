import path from 'node:path';
import type { JellyfinItem, JellyfinMediaSource, JellyfinMediaStream } from '../jellyfin/types.js';
import type { Store, VirtualSection } from '../store.js';
import type { PlexNode } from './serializer.js';

const TICKS_PER_MS = 10_000;

export function ticksToMs(ticks?: number): number | undefined {
  if (!ticks || !Number.isFinite(ticks) || ticks <= 0) return undefined;
  return Math.round(ticks / TICKS_PER_MS);
}

export function msToTicks(ms?: number): number {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms * TICKS_PER_MS);
}

export function toUnixSeconds(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return Math.floor(ms / 1000);
}

export function normalizeContainer(raw?: string, filePath?: string): string {
  const c = (raw ?? '').toLowerCase();
  if (c.includes('matroska') || c.includes('mkv')) return 'mkv';
  if (c.includes('mp4') || c.includes('m4v') || c.includes('mov')) return 'mp4';
  if (c.includes('mpegts') || c === 'ts' || c === 'm2ts') return 'mpegts';
  if (c.includes('webm')) return 'webm';
  if (c.includes('avi')) return 'avi';
  if (c.includes('rmvb') || c === 'rm') return 'rmvb';
  if (c.includes('flv')) return 'flv';
  if (c.includes('asf') || c.includes('wmv')) return 'asf';
  if (c === 'mpeg' || c === 'mpg') return 'mpeg';
  if (c.includes('ogg')) return 'ogg';

  if (filePath) {
    const ext = path.extname(filePath.split('?')[0]).toLowerCase().replace('.', '');
    if (ext === 'mkv' || ext === 'mp4' || ext === 'm4v' || ext === 'mov' || ext === 'webm' || ext === 'avi' || ext === 'ts') {
      return ext === 'm4v' || ext === 'mov' ? 'mp4' : ext === 'ts' ? 'mpegts' : ext;
    }
    if (ext === 'rmvb' || ext === 'rm') return 'rmvb';
    if (ext === 'flv') return 'flv';
    if (ext === 'asf' || ext === 'wmv') return 'asf';
    if (ext === 'mpg' || ext === 'mpeg') return 'mpeg';
    if (ext === 'ogg' || ext === 'ogv') return 'ogg';
  }
  return 'mp4';
}

export function normalizeVideoCodec(raw?: string): string {
  const c = (raw ?? '').toLowerCase();
  if (c === 'h264' || c === 'avc' || c === 'avc1') return 'h264';
  if (c === 'hevc' || c === 'h265' || c === 'hev1' || c === 'hvc1') return 'hevc';
  if (c === 'av1') return 'av1';
  if (c === 'vp9') return 'vp9';
  if (c === 'vp8') return 'vp8';
  if (c === 'mpeg4') return 'mpeg4';
  if (c === 'mpeg2video' || c === 'mpeg2') return 'mpeg2video';
  if (c === 'vc1') return 'vc1';
  return c || 'h264';
}

export function normalizeAudioCodec(raw?: string): string {
  const c = (raw ?? '').toLowerCase();
  if (c === 'aac' || c === 'mp4a') return 'aac';
  if (c === 'ac3' || c === 'a52') return 'ac3';
  if (c === 'eac3' || c === 'ec-3' || c === 'dd+') return 'eac3';
  if (c === 'dts' || c === 'dca') return 'dca';
  if (c === 'truehd') return 'truehd';
  if (c === 'flac') return 'flac';
  if (c === 'opus') return 'opus';
  if (c === 'mp3') return 'mp3';
  if (c === 'vorbis') return 'vorbis';
  if (c.startsWith('pcm')) return 'pcm';
  return c || 'aac';
}

export function normalizeSubtitleCodec(raw?: string): string {
  const c = (raw ?? '').toLowerCase();
  if (c === 'subrip' || c === 'srt') return 'srt';
  if (c === 'ass' || c === 'ssa') return 'ass';
  if (c === 'webvtt' || c === 'vtt') return 'vtt';
  if (c === 'pgssub' || c === 'pgs' || c === 'hdmv_pgs_subtitle') return 'pgs';
  if (c === 'dvdsub' || c === 'vobsub') return 'vobsub';
  if (c === 'mov_text' || c === 'tx3g') return 'mov_text';
  return c || 'srt';
}

export function isImageSubtitleCodec(codec: string): boolean {
  const c = codec.toLowerCase();
  return c === 'pgs' || c === 'vobsub' || c === 'dvb_subtitle' || c === 'dvdsub' || c === 'pgssub';
}

export function videoResolutionLabel(width?: number, height?: number): string {
  const h = height ?? 0;
  const w = width ?? 0;
  if (w >= 3200 || h >= 1800) return '4k';
  if (h >= 900 || w >= 1600) return '1080';
  if (h >= 600 || w >= 1000) return '720';
  if (h >= 400 || w >= 640) return '480';
  return 'sd';
}

function frameRateLabel(fps?: number): string | undefined {
  if (!fps || !Number.isFinite(fps)) return undefined;
  if (fps >= 55) return '60p';
  if (fps >= 45) return '50p';
  if (fps >= 28) return '30p';
  if (fps >= 24.5) return '25p';
  return '24p';
}

function languageName(code?: string): { language?: string; languageCode?: string; languageTag?: string } {
  if (!code) return {};
  const c = code.toLowerCase();
  const map: Record<string, [string, string, string]> = {
    zho: ['Chinese', 'zho', 'zh'],
    chi: ['Chinese', 'zho', 'zh'],
    zh: ['Chinese', 'zho', 'zh'],
    chs: ['Chinese (Simplified)', 'zho', 'zh-CN'],
    cht: ['Chinese (Traditional)', 'zho', 'zh-TW'],
    eng: ['English', 'eng', 'en'],
    en: ['English', 'eng', 'en'],
    jpn: ['Japanese', 'jpn', 'ja'],
    ja: ['Japanese', 'jpn', 'ja'],
    kor: ['Korean', 'kor', 'ko'],
    ko: ['Korean', 'kor', 'ko'],
    fra: ['French', 'fra', 'fr'],
    fre: ['French', 'fra', 'fr'],
    deu: ['German', 'deu', 'de'],
    ger: ['German', 'deu', 'de'],
    spa: ['Spanish', 'spa', 'es'],
    rus: ['Russian', 'rus', 'ru'],
    und: ['Unknown', 'und', 'und'],
  };
  const hit = map[c];
  if (hit) return { language: hit[0], languageCode: hit[1], languageTag: hit[2] };
  return { language: code, languageCode: c.slice(0, 3), languageTag: c.slice(0, 2) };
}

export function buildGuid(item: JellyfinItem): { primary: string; all: PlexNode[] } {
  const pids = item.ProviderIds ?? {};
  const all: PlexNode[] = [];
  let primary = `local://${item.Id}`;

  if (pids.Tmdb) {
    all.push({ id: `tmdb://${pids.Tmdb}` });
    primary = `com.plexapp.agents.themoviedb://${pids.Tmdb}?lang=zh`;
  }
  if (pids.Imdb) {
    all.push({ id: `imdb://${pids.Imdb}` });
    if (!pids.Tmdb) primary = `com.plexapp.agents.imdb://${pids.Imdb}?lang=zh`;
  }
  if (pids.Tvdb) {
    all.push({ id: `tvdb://${pids.Tvdb}` });
    if (!pids.Tmdb && !pids.Imdb) primary = `com.plexapp.agents.thetvdb://${pids.Tvdb}?lang=zh`;
  }
  return { primary, all };
}

/**
 * For .strm files Jellyfin reports Size = ~160 bytes (the size of the .strm text file).
 * Synthesize an estimated byte size from bitrate * duration so Plex clients (including PS5)
 * never treat the video as corrupt/empty.
 */
export function estimateMediaSize(source: JellyfinMediaSource, durationMs: number): number {
  const rawSize = source.Size ?? 0;
  if (rawSize >= 100_000) return rawSize;
  const bitrateBps = source.Bitrate ?? 4_000_000;
  if (durationMs > 0) {
    return Math.max(10_000_000, Math.round((bitrateBps / 8) * (durationMs / 1000)));
  }
  return 1_500_000_000;
}

export function makeStreamId(ratingKey: number, streamIndex: number): number {
  return ratingKey * 1000 + Math.max(0, Math.min(999, streamIndex));
}

export function parseStreamId(streamId: number | string): { ratingKey: number; streamIndex: number } | null {
  const n = Number(streamId);
  if (!Number.isFinite(n) || n < 1000) return null;
  const ratingKey = Math.floor(n / 1000);
  const streamIndex = n % 1000;
  return { ratingKey, streamIndex };
}

export interface MapMediaOptions {
  store: Store;
  item: JellyfinItem;
  ratingKey: number;
  selectedAudioIndex?: number;
  selectedSubtitleIndex?: number; // -1 means none
  includeFullStreams?: boolean;
  exposeEmbeddedSubtitleKeys?: boolean;
}

export function mapJellyfinStreamsToPlex(
  streams: JellyfinMediaStream[],
  ratingKey: number,
  source: JellyfinMediaSource,
  selectedAudioIndex?: number,
  selectedSubtitleIndex?: number,
  exposeEmbeddedSubtitleKeys = false,
): PlexNode[] {
  const result: PlexNode[] = [];
  let audioDefaultPicked = false;
  const hasExplicitAudio =
    selectedAudioIndex !== undefined && streams.some((s) => s.Type === 'Audio' && s.Index === selectedAudioIndex);

  for (const s of streams) {
    if (s.Type !== 'Video' && s.Type !== 'Audio' && s.Type !== 'Subtitle') continue;
    const id = makeStreamId(ratingKey, s.Index);
    const lang = languageName(s.Language);
    const isExternal = Boolean(s.IsExternal);
    const externalBefore = isExternal
      ? 0
      : streams.reduce((acc, x) => acc + (Boolean(x.IsExternal) && x.Index < s.Index ? 1 : 0), 0);
    const containerIndex = Math.max(0, s.Index - externalBefore);

    if (s.Type === 'Video') {
      const codec = normalizeVideoCodec(s.Codec);
      const fps = s.AverageFrameRate ?? s.RealFrameRate;
      const height = s.Height ?? 0;
      const node: PlexNode = {
        id,
        streamType: 1,
        index: containerIndex,
        codec,
        bitrate: s.BitRate ? Math.round(s.BitRate / 1000) : undefined,
        bitDepth: s.BitDepth ?? 8,
        chromaSubsampling: '4:2:0',
        width: s.Width,
        height: s.Height,
        frameRate: fps ? Number(fps.toFixed(3)) : undefined,
        profile: s.Profile ? s.Profile.toLowerCase() : undefined,
        level: s.Level,
        refFrames: s.RefFrames,
        displayTitle: s.DisplayTitle || (height ? `${height}p (${codec.toUpperCase()})` : codec.toUpperCase()),
        extendedDisplayTitle:
          s.DisplayTitle || (height ? `${height}p (${codec.toUpperCase()})` : codec.toUpperCase()),
        default: Boolean(s.IsDefault),
      };
      if (s.VideoRangeType && s.VideoRangeType !== 'SDR' && s.VideoRangeType !== 'Unknown') {
        node.colorSpace = 'bt2020nc';
        node.colorTrc = s.VideoRangeType.toLowerCase().includes('hlg') ? 'arib-std-b67' : 'smpte2084';
      }
      result.push(node);
    } else if (s.Type === 'Audio') {
      const codec = normalizeAudioCodec(s.Codec);
      const isSelected = hasExplicitAudio
        ? s.Index === selectedAudioIndex
        : !audioDefaultPicked && (s.IsDefault || true);
      if (isSelected) audioDefaultPicked = true;

      result.push({
        id,
        streamType: 2,
        index: containerIndex,
        codec,
        channels: s.Channels ?? 2,
        audioChannelLayout: s.ChannelLayout ?? (s.Channels && s.Channels >= 6 ? '5.1' : 'stereo'),
        bitrate: s.BitRate ? Math.round(s.BitRate / 1000) : undefined,
        samplingRate: s.SampleRate ?? 48000,
        profile: s.Profile ? s.Profile.toLowerCase() : undefined,
        default: Boolean(s.IsDefault),
        selected: isSelected,
        language: lang.language,
        languageCode: lang.languageCode,
        languageTag: lang.languageTag,
        title: s.Title,
        displayTitle: s.DisplayTitle || `${lang.language ?? 'Audio'} (${codec.toUpperCase()})`,
        extendedDisplayTitle: s.DisplayTitle || `${lang.language ?? 'Audio'} (${codec.toUpperCase()})`,
      });
    } else if (s.Type === 'Subtitle') {
      const codec = normalizeSubtitleCodec(s.Codec);
      const isSelected =
        selectedSubtitleIndex !== undefined && selectedSubtitleIndex >= 0 && s.Index === selectedSubtitleIndex;
      const node: PlexNode = {
        id,
        streamType: 3,
        ...(isExternal ? {} : { index: containerIndex }),
        codec,
        default: Boolean(s.IsDefault),
        forced: Boolean(s.IsForced),
        hearingImpaired: Boolean(s.IsHearingImpaired),
        selected: isSelected,
        language: lang.language,
        languageCode: lang.languageCode,
        languageTag: lang.languageTag,
        title: s.Title,
        displayTitle: s.DisplayTitle || `${lang.language ?? 'Subtitle'} (${codec.toUpperCase()})`,
        extendedDisplayTitle: s.DisplayTitle || `${lang.language ?? 'Subtitle'} (${codec.toUpperCase()})`,
      };
      if (!isImageSubtitleCodec(codec) && (isExternal || exposeEmbeddedSubtitleKeys)) {
        const ext = codec === 'vtt' ? 'vtt' : !exposeEmbeddedSubtitleKeys && codec === 'ass' ? 'ass' : 'srt';
        node.key = `/library/streams/${id}?format=${ext}`;
        node.format = ext;
      } else if (isImageSubtitleCodec(codec)) {
        node.canAutoSync = false;
      }
      void source;
      result.push(node);
    }
  }

  return result;
}

export function mapMediaSource(opts: MapMediaOptions): PlexNode | null {
  const { item, ratingKey, store } = opts;
  const source = item.MediaSources?.[0];
  if (!source) return null;

  const streams = source.MediaStreams ?? item.MediaStreams ?? [];
  const video = streams.find((s) => s.Type === 'Video');
  const audio =
    (opts.selectedAudioIndex !== undefined
      ? streams.find((s) => s.Type === 'Audio' && s.Index === opts.selectedAudioIndex)
      : undefined) ??
    streams.find((s) => s.Type === 'Audio' && s.IsDefault) ??
    streams.find((s) => s.Type === 'Audio');

  const container = normalizeContainer(source.Container ?? item.Container, source.Path ?? item.Path);
  const durationMs = ticksToMs(source.RunTimeTicks ?? item.RunTimeTicks) ?? 0;
  const size = estimateMediaSize(source, durationMs);
  const bitrateKbps = source.Bitrate
    ? Math.round(source.Bitrate / 1000)
    : durationMs > 0
      ? Math.round((size * 8) / durationMs)
      : 4000;

  const width = video?.Width ?? 1920;
  const height = video?.Height ?? 1080;
  const aspectRatio = height > 0 ? Number((width / height).toFixed(2)) : 1.78;
  const ts = toUnixSeconds(item.DateCreated) ?? Math.floor(Date.now() / 1000);
  const fileExt = container === 'mpegts' ? 'ts' : container;
  const sel = store.getTrackSelection(ratingKey);
  const audioIdx = opts.selectedAudioIndex ?? sel.audioStreamIndex;
  const subIdx = opts.selectedSubtitleIndex ?? sel.subtitleStreamIndex;

  const part: PlexNode = {
    id: ratingKey,
    key: `/library/parts/${ratingKey}/${ts}/file.${fileExt}`,
    duration: durationMs || undefined,
    // Always synthetic: the real path or .strm URL would show clients the server's directories, or credentials.
    file: `/media/${ratingKey}.${fileExt}`,
    size,
    container,
    videoProfile: video?.Profile ? video.Profile.toLowerCase() : undefined,
    audioProfile: audio?.Profile ? audio.Profile.toLowerCase() : undefined,
    has64bitOffsets: container === 'mp4',
    optimizedForStreaming: container === 'mp4',
  };

  if (opts.includeFullStreams !== false && streams.length > 0) {
    part.Stream = mapJellyfinStreamsToPlex(
      streams,
      ratingKey,
      source,
      audioIdx,
      subIdx,
      Boolean(opts.exposeEmbeddedSubtitleKeys),
    );
  }

  return {
    id: ratingKey,
    duration: durationMs || undefined,
    bitrate: bitrateKbps,
    width,
    height,
    aspectRatio,
    audioChannels: audio?.Channels ?? 2,
    audioCodec: normalizeAudioCodec(audio?.Codec),
    videoCodec: normalizeVideoCodec(video?.Codec),
    videoResolution: videoResolutionLabel(width, height),
    container,
    videoFrameRate: frameRateLabel(video?.AverageFrameRate ?? video?.RealFrameRate),
    videoProfile: video?.Profile ? video.Profile.toLowerCase() : undefined,
    optimizedForStreaming: container === 'mp4' ? 1 : 0,
    hasVoiceActivity: false,
    Part: [part],
  };
}

export function mapJellyfinItemToPlex(
  item: JellyfinItem,
  store: Store,
  section?: VirtualSection,
  opts?: {
    includeMedia?: boolean;
    includeFullStreams?: boolean;
    includeDetails?: boolean;
    exposeEmbeddedSubtitleKeys?: boolean;
  },
): PlexNode {
  const ratingKey = store.getOrAssignRatingKey(item.Id);
  const ts = toUnixSeconds(item.DateCreated) ?? toUnixSeconds(item.PremiereDate) ?? Math.floor(Date.now() / 1000);
  const type =
    item.Type === 'Movie'
      ? 'movie'
      : item.Type === 'Series'
        ? 'show'
        : item.Type === 'Season'
          ? 'season'
          : item.Type === 'Episode'
            ? 'episode'
            : 'movie';

  const durationMs = ticksToMs(item.RunTimeTicks ?? item.MediaSources?.[0]?.RunTimeTicks);
  const viewOffsetMs = ticksToMs(item.UserData?.PlaybackPositionTicks);
  const lastViewedAt = toUnixSeconds(item.UserData?.LastPlayedDate);
  const guids = buildGuid(item);

  const hasPrimary = Boolean(item.ImageTags?.Primary);
  const hasBackdrop = Boolean(item.BackdropImageTags?.length);

  const node: PlexNode = {
    ratingKey: String(ratingKey),
    key: type === 'show' || type === 'season' ? `/library/metadata/${ratingKey}/children` : `/library/metadata/${ratingKey}`,
    guid: guids.primary,
    type,
    title: item.Name,
    originalTitle: item.OriginalTitle && item.OriginalTitle !== item.Name ? item.OriginalTitle : undefined,
    titleSort: item.SortName || undefined,
    summary: item.Overview ?? '',
    tagline: item.Taglines?.[0],
    contentRating: item.OfficialRating,
    audienceRating: item.CommunityRating ? Number(item.CommunityRating.toFixed(1)) : undefined,
    rating: item.CommunityRating ? Number(item.CommunityRating.toFixed(1)) : undefined,
    year: item.ProductionYear,
    originallyAvailableAt: item.PremiereDate ? item.PremiereDate.slice(0, 10) : undefined,
    duration: durationMs,
    viewOffset: viewOffsetMs && viewOffsetMs > 0 ? viewOffsetMs : undefined,
    viewCount: item.UserData?.PlayCount && item.UserData.PlayCount > 0 ? item.UserData.PlayCount : item.UserData?.Played ? 1 : undefined,
    lastViewedAt,
    addedAt: ts,
    updatedAt: ts,
    studio: item.Studios?.[0]?.Name,
  };

  if (section) {
    node.librarySectionID = section.sectionId;
    node.librarySectionKey = `/library/sections/${section.sectionId}`;
    node.librarySectionTitle = section.title;
  }

  if (hasPrimary) {
    node.thumb = `/library/metadata/${ratingKey}/thumb/${ts}`;
  }
  if (hasBackdrop) {
    node.art = `/library/metadata/${ratingKey}/art/${ts}`;
  }

  if (type === 'show') {
    const leafCount = item.RecursiveItemCount ?? 0;
    const unplayed = item.UserData?.UnplayedItemCount ?? leafCount;
    node.leafCount = leafCount;
    node.viewedLeafCount = Math.max(0, leafCount - unplayed);
    node.childCount = item.ChildCount ?? 1;
  } else if (type === 'season') {
    const seriesKey = item.SeriesId ? store.getOrAssignRatingKey(item.SeriesId) : undefined;
    node.index = item.IndexNumber ?? 1;
    node.leafCount = item.RecursiveItemCount ?? item.ChildCount ?? 0;
    const unplayed = item.UserData?.UnplayedItemCount ?? 0;
    node.viewedLeafCount = Math.max(0, Number(node.leafCount) - unplayed);
    if (seriesKey) {
      node.parentRatingKey = String(seriesKey);
      node.parentKey = `/library/metadata/${seriesKey}`;
      node.parentTitle = item.SeriesName;
      node.parentThumb = `/library/metadata/${seriesKey}/thumb/${ts}`;
      node.parentArt = `/library/metadata/${seriesKey}/art/${ts}`;
      if (!node.thumb) node.thumb = `/library/metadata/${seriesKey}/thumb/${ts}`;
      if (!node.art) node.art = `/library/metadata/${seriesKey}/art/${ts}`;
    }
  } else if (type === 'episode') {
    node.index = item.IndexNumber ?? 1;
    node.parentIndex = item.ParentIndexNumber ?? 1;
    if (item.SeasonId) {
      const seasonKey = store.getOrAssignRatingKey(item.SeasonId);
      node.parentRatingKey = String(seasonKey);
      node.parentKey = `/library/metadata/${seasonKey}`;
      node.parentTitle = item.SeasonName || `Season ${node.parentIndex}`;
      node.parentThumb = `/library/metadata/${seasonKey}/thumb/${ts}`;
    }
    if (item.SeriesId) {
      const seriesKey = store.getOrAssignRatingKey(item.SeriesId);
      node.grandparentRatingKey = String(seriesKey);
      node.grandparentKey = `/library/metadata/${seriesKey}`;
      node.grandparentTitle = item.SeriesName;
      node.grandparentThumb = `/library/metadata/${seriesKey}/thumb/${ts}`;
      node.grandparentArt = `/library/metadata/${seriesKey}/art/${ts}`;
      if (!node.art) node.art = `/library/metadata/${seriesKey}/art/${ts}`;
      if (!node.thumb) node.thumb = `/library/metadata/${seriesKey}/thumb/${ts}`;
    }
  }

  if (opts?.includeMedia !== false && (type === 'movie' || type === 'episode')) {
    const media = mapMediaSource({
      store,
      item,
      ratingKey,
      includeFullStreams: opts?.includeFullStreams,
      exposeEmbeddedSubtitleKeys: opts?.exposeEmbeddedSubtitleKeys,
    });
    if (media) {
      node.Media = [media];
    }
  }

  if (opts?.includeDetails !== false) {
    if (guids.all.length > 0) node.Guid = guids.all;
    if (item.Genres && item.Genres.length > 0) {
      node.Genre = item.Genres.map((g, idx) => ({
        id: idx + 1,
        filter: `genre=${encodeURIComponent(g)}`,
        tag: g,
      }));
    }
    if (item.People && item.People.length > 0) {
      const directors = item.People.filter((p) => p.Type === 'Director');
      const writers = item.People.filter((p) => p.Type === 'Writer');
      const actors = item.People.filter((p) => p.Type === 'Actor').slice(0, 20);
      if (directors.length > 0) {
        node.Director = directors.map((p, idx) => ({ id: idx + 1, tag: p.Name }));
      }
      if (writers.length > 0) {
        node.Writer = writers.map((p, idx) => ({ id: idx + 1, tag: p.Name }));
      }
      if (actors.length > 0) {
        node.Role = actors.map((p, idx) => ({
          id: idx + 1,
          tag: p.Name,
          role: p.Role,
          thumb: p.Id ? `/library/metadata/${store.getOrAssignRatingKey(p.Id)}/thumb/${ts}` : undefined,
        }));
      }
    }
    const images: PlexNode[] = [];
    if (node.thumb) images.push({ alt: item.Name, type: 'coverPoster', url: node.thumb });
    if (node.art) images.push({ alt: item.Name, type: 'background', url: node.art });
    if (images.length > 0) node.Image = images;
  }

  return node;
}

export function mapSectionToPlexDirectory(section: VirtualSection, nowSec = Math.floor(Date.now() / 1000)): PlexNode {
  const isShow = section.type === 'show';
  return {
    _tag: 'Directory',
    allowSync: false,
    art: `/library/sections/${section.sectionId}/art`,
    composite: `/library/sections/${section.sectionId}/composite/${nowSec}`,
    filters: true,
    refreshing: false,
    thumb: `/library/sections/${section.sectionId}/thumb`,
    key: String(section.sectionId),
    type: section.type,
    title: section.title,
    agent: isShow ? 'tv.plex.agents.series' : 'tv.plex.agents.movie',
    scanner: isShow ? 'Plex TV Series' : 'Plex Movie',
    language: 'en-US',
    uuid: section.uuid,
    updatedAt: nowSec,
    createdAt: nowSec,
    scannedAt: nowSec,
    content: true,
    directory: true,
    contentChangedAt: nowSec,
    hidden: 0,
    Location: [{ id: section.sectionId, path: `/jellyfin/${section.libraryId}` }],
  };
}
