import { makeStreamId } from '../plex/mapper.js';
import { formatIsoDuration } from '../plex/playback/dashManager.js';
import type { PlexNode } from '../plex/serializer.js';
import type { Store, VirtualSection } from '../store.js';
import { makeBiliPageId, makeBiliVideoId } from './ids.js';
import { biliLanToPlexLang } from './subtitle.js';
import type {
  BiliDashStream,
  BiliNormalizedStream,
  BiliPage,
  BiliPlayUrlResult,
  BiliSubtitleTrack,
  BiliVideoDetail,
  BiliVideoSummary,
} from './types.js';

function formatPlayCount(count: number): string {
  if (!count || count <= 0) return '';
  if (count >= 10000) return `${(count / 10000).toFixed(1)}万播放`;
  return `${count}播放`;
}

function buildSummaryText(item: BiliVideoSummary, extra?: string): string {
  const metaParts: string[] = [];
  if (item.ownerName) metaParts.push(`UP: ${item.ownerName}`);
  const views = formatPlayCount(item.viewCount);
  if (views) metaParts.push(views);
  if (item.tname) metaParts.push(item.tname);
  if (item.pagesCount && item.pagesCount > 1) metaParts.push(`共 ${item.pagesCount}P`);
  if (extra) metaParts.push(extra);
  const head = metaParts.join(' · ');
  if (head && item.desc) return `${head}\n${item.desc}`;
  return head || item.desc || '';
}

export function buildBiliSubtitleStreams(
  ratingKey: number,
  subtitles: BiliSubtitleTrack[],
  selectedSubtitleIndex?: number,
): PlexNode[] {
  if (!subtitles || subtitles.length === 0) return [];
  return subtitles.map((track, i) => {
    const streamIdx = 10 + i;
    const id = makeStreamId(ratingKey, streamIdx);
    let selected = false;
    if (selectedSubtitleIndex === -1) {
      selected = false;
    } else if (selectedSubtitleIndex !== undefined && selectedSubtitleIndex >= 10) {
      selected = streamIdx === selectedSubtitleIndex;
    } else {
      selected = i === 0;
    }
    return {
      id,
      streamType: 3,
      codec: 'srt',
      format: 'srt',
      index: streamIdx,
      default: i === 0,
      selected,
      key: `/library/streams/${id}?format=srt`,
      location: 'sidecar',
      decision: 'copy',
      title: track.lanDoc,
      displayTitle: track.lanDoc,
      extendedDisplayTitle: `${track.lanDoc} (SRT)`,
      ...biliLanToPlexLang(track.lan),
    };
  });
}

function buildDefaultMediaNode(
  ratingKey: number,
  durationMs: number,
  width = 1920,
  height = 1080,
  subtitles: BiliSubtitleTrack[] = [],
  selectedSubtitleIndex?: number,
): PlexNode {
  return {
    id: ratingKey,
    duration: durationMs,
    bitrate: 4000,
    width,
    height,
    aspectRatio: Number((width / Math.max(1, height)).toFixed(2)),
    audioChannels: 2,
    audioCodec: 'aac',
    videoCodec: 'h264',
    videoResolution: height >= 2000 ? '4k' : height >= 1000 ? '1080' : '720',
    container: 'mp4',
    Part: [
      {
        id: ratingKey,
        key: `/library/parts/${ratingKey}`,
        duration: durationMs,
        container: 'mp4',
        Stream: [
          {
            id: makeStreamId(ratingKey, 0),
            streamType: 1,
            codec: 'h264',
            index: 0,
            default: true,
            width,
            height,
            displayTitle: `${height >= 2000 ? '4K' : height >= 1000 ? '1080P' : '720P'} (H.264)`,
          },
          {
            id: makeStreamId(ratingKey, 1),
            streamType: 2,
            codec: 'aac',
            index: 1,
            default: true,
            selected: true,
            channels: 2,
            displayTitle: 'AAC Stereo',
          },
          ...buildBiliSubtitleStreams(ratingKey, subtitles, selectedSubtitleIndex),
        ],
      },
    ],
  };
}

export function mapBiliSummaryToPlex(
  item: BiliVideoSummary,
  store: Store,
  sec?: VirtualSection,
  opts?: {
    includeMedia?: boolean;
    width?: number;
    height?: number;
    subtitles?: BiliSubtitleTrack[];
    selectedSubtitleIndex?: number;
  },
): PlexNode {
  const ratingKey = store.getOrAssignRatingKey(makeBiliVideoId(item.bvid));
  const durationMs = Math.max(1000, item.durationSec * 1000);
  const year = item.pubdate > 0 ? new Date(item.pubdate * 1000).getUTCFullYear() : undefined;
  const node: PlexNode = {
    _tag: 'Video',
    ratingKey: String(ratingKey),
    key: `/library/metadata/${ratingKey}`,
    guid: `bilibili://video/${item.bvid}`,
    type: 'movie',
    title: item.title,
    originalTitle: item.bvid,
    studio: item.ownerName || 'Bilibili',
    summary: buildSummaryText(item),
    duration: durationMs,
    year,
    addedAt: item.pubdate || Math.floor(Date.now() / 1000),
    updatedAt: item.pubdate || Math.floor(Date.now() / 1000),
    thumb: `/library/metadata/${ratingKey}/thumb/fit2`,
    art: `/library/metadata/${ratingKey}/art`,
    viewCount: 0,
    contentRating: 'Bilibili',
    librarySectionID: sec?.sectionId,
    librarySectionTitle: sec?.title,
    librarySectionUUID: sec?.uuid,
  };
  if (item.ownerName) {
    node.Tag = undefined;
    node.Genre = item.tname ? [{ tag: item.tname }] : undefined;
  }
  if (opts?.includeMedia) {
    node.Media = [
      buildDefaultMediaNode(
        ratingKey,
        durationMs,
        opts.width,
        opts.height,
        opts.subtitles,
        opts.selectedSubtitleIndex,
      ),
    ];
  }
  return node;
}

export function mapBiliPageToPlex(
  detail: BiliVideoDetail,
  page: BiliPage,
  store: Store,
  sec?: VirtualSection,
  opts?: { includeMedia?: boolean; subtitles?: BiliSubtitleTrack[]; selectedSubtitleIndex?: number },
): PlexNode {
  const ratingKey = store.getOrAssignRatingKey(makeBiliPageId(detail.bvid, page.cid, page.page));
  const durationMs = Math.max(1000, (page.durationSec || detail.durationSec) * 1000);
  const year = detail.pubdate > 0 ? new Date(detail.pubdate * 1000).getUTCFullYear() : undefined;
  const node: PlexNode = {
    _tag: 'Video',
    ratingKey: String(ratingKey),
    key: `/library/metadata/${ratingKey}`,
    guid: `bilibili://video/${detail.bvid}/p${page.page}`,
    type: 'movie',
    title: `P${page.page} ${page.part} - ${detail.title}`,
    originalTitle: detail.bvid,
    studio: detail.ownerName || 'Bilibili',
    summary: buildSummaryText(detail, `分P: P${page.page} ${page.part}`),
    duration: durationMs,
    year,
    addedAt: detail.pubdate || Math.floor(Date.now() / 1000),
    updatedAt: detail.pubdate || Math.floor(Date.now() / 1000),
    thumb: `/library/metadata/${ratingKey}/thumb/fit2`,
    art: `/library/metadata/${ratingKey}/art`,
    viewCount: 0,
    contentRating: 'Bilibili',
    librarySectionID: sec?.sectionId,
    librarySectionTitle: sec?.title,
    librarySectionUUID: sec?.uuid,
  };
  if (opts?.includeMedia) {
    node.Media = [
      buildDefaultMediaNode(
        ratingKey,
        durationMs,
        detail.dimension?.width,
        detail.dimension?.height,
        opts.subtitles,
        opts.selectedSubtitleIndex,
      ),
    ];
  }
  return node;
}

function normalizeStream(raw: BiliDashStream, fallbackMime: string): BiliNormalizedStream | null {
  const baseUrl = raw.baseUrl ?? raw.base_url ?? '';
  const backups = raw.backupUrl ?? raw.backup_url ?? [];
  const urls = [baseUrl, ...backups].filter((u) => Boolean(u && /^https?:\/\//i.test(u)));
  if (urls.length === 0) return null;

  const segBase = raw.segmentBase ?? raw.SegmentBase;
  const initRange = segBase?.initialization ?? segBase?.Initialization ?? '';
  const indexRange = segBase?.indexRange ?? segBase?.index_range ?? '';
  if (!initRange || !indexRange) return null;

  return {
    id: raw.id,
    urls,
    bandwidth: Number(raw.bandwidth) || 0,
    mimeType: raw.mimeType ?? raw.mime_type ?? fallbackMime,
    codecs: raw.codecs || '',
    width: Number(raw.width) || 0,
    height: Number(raw.height) || 0,
    frameRate: raw.frameRate ?? raw.frame_rate ?? '30',
    codecid: Number(raw.codecid) || 0,
    initRange,
    indexRange,
  };
}

function isAv1(s: BiliNormalizedStream): boolean {
  return s.codecid === 13 || s.codecs.toLowerCase().startsWith('av01');
}

function isAvc(s: BiliNormalizedStream): boolean {
  return s.codecid === 7 || s.codecs.toLowerCase().startsWith('avc1') || s.codecs.toLowerCase().startsWith('avc3');
}

export function selectBiliDashStreams(
  playUrl: BiliPlayUrlResult,
  maxVideoBitrateKbps?: number,
  maxQualityId?: number,
): { video: BiliNormalizedStream | null; audio: BiliNormalizedStream | null } {
  const rawVideos = playUrl.dash?.video ?? [];
  const normVideos = rawVideos
    .map((v) => normalizeStream(v, 'video/mp4'))
    .filter((v): v is BiliNormalizedStream => Boolean(v));

  let candidateVideos = normVideos.filter((v) => !isAv1(v));
  if (candidateVideos.length === 0) candidateVideos = normVideos;

  if (maxQualityId && maxQualityId > 0 && candidateVideos.length > 1) {
    const withinQn = candidateVideos.filter((v) => v.id <= maxQualityId);
    if (withinQn.length > 0) {
      candidateVideos = withinQn;
    } else {
      candidateVideos = [...candidateVideos].sort((a, b) => a.id - b.id).slice(0, 1);
    }
  }

  if (maxVideoBitrateKbps && maxVideoBitrateKbps > 0 && candidateVideos.length > 1) {
    const maxBps = maxVideoBitrateKbps * 1000;
    const within = candidateVideos.filter((v) => v.bandwidth <= maxBps);
    if (within.length > 0) {
      candidateVideos = within;
    } else {
      candidateVideos = [...candidateVideos].sort((a, b) => a.bandwidth - b.bandwidth).slice(0, 1);
    }
  }

  // Highest quality id first, then prefer AVC (codecid 7) over HEVC at same tier for PS5/Web reliability, then highest bitrate
  candidateVideos.sort((a, b) => {
    if (b.id !== a.id) return b.id - a.id;
    const aAvc = isAvc(a) ? 1 : 0;
    const bAvc = isAvc(b) ? 1 : 0;
    if (bAvc !== aAvc) return bAvc - aAvc;
    return b.bandwidth - a.bandwidth;
  });

  const rawAudios = playUrl.dash?.audio ?? [];
  const normAudios = rawAudios
    .map((a) => normalizeStream(a, 'audio/mp4'))
    .filter((a): a is BiliNormalizedStream => Boolean(a));

  const aacAudios = normAudios.filter((a) => a.codecs.toLowerCase().startsWith('mp4a'));
  const candidateAudios = aacAudios.length > 0 ? aacAudios : normAudios;
  candidateAudios.sort((a, b) => {
    if (b.id !== a.id) return b.id - a.id;
    return b.bandwidth - a.bandwidth;
  });

  return {
    video: candidateVideos[0] ?? null,
    audio: candidateAudios[0] ?? null,
  };
}

export function buildBiliDashMpd(params: {
  sessionId: string;
  durationMs: number;
  video: BiliNormalizedStream;
  audio: BiliNormalizedStream | null;
}): string {
  const dur = formatIsoDuration(params.durationMs);
  const v = params.video;
  const audioSet = params.audio
    ? `\n    <AdaptationSet id="1" contentType="audio" segmentAlignment="true" subsegmentAlignment="true" subsegmentStartsWithSAP="1">
      <Representation id="1" mimeType="${params.audio.mimeType}" codecs="${params.audio.codecs}" bandwidth="${Math.max(1, params.audio.bandwidth)}" audioSamplingRate="48000">
        <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2" />
        <BaseURL>session/${params.sessionId}/bili-audio.m4s</BaseURL>
        <SegmentBase indexRange="${params.audio.indexRange}">
          <Initialization range="${params.audio.initRange}" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>`
    : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns="urn:mpeg:dash:schema:mpd:2011"
  profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"
  type="static"
  mediaPresentationDuration="${dur}"
  minBufferTime="PT4S">
  <Period id="0" start="PT0S" duration="${dur}">
    <AdaptationSet id="0" contentType="video" segmentAlignment="true" subsegmentAlignment="true" subsegmentStartsWithSAP="1">
      <Representation id="0" mimeType="${v.mimeType}" codecs="${v.codecs}" bandwidth="${Math.max(1, v.bandwidth)}" width="${v.width || 1920}" height="${v.height || 1080}" frameRate="${v.frameRate || '30'}">
        <BaseURL>session/${params.sessionId}/bili-video.m4s</BaseURL>
        <SegmentBase indexRange="${v.indexRange}">
          <Initialization range="${v.initRange}" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>${audioSet}
  </Period>
</MPD>
`;
}
