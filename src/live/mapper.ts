import { makeStreamId } from '../plex/mapper.js';
import type { PlexNode } from '../plex/serializer.js';
import type { Store, VirtualSection } from '../store.js';
import { makeLiveRoomId, platformLabel } from './ids.js';
import type { LiveRoomSummary } from './types.js';

export const LIVE_SYNTHETIC_DURATION_MS = 43_200_000; // 12h placeholder for live streams

function formatOnlineCount(n: number): string {
  if (!n || n <= 0) return '';
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万人气`;
  return `${n}人气`;
}

function buildLiveSummaryText(room: LiveRoomSummary, extra?: string): string {
  const parts: string[] = [
    platformLabel(room.platform) + '直播',
    room.status === false ? '未开播' : '直播中',
  ];
  const online = formatOnlineCount(room.online);
  if (online && room.status !== false) parts.push(online);
  if (room.areaName) parts.push(room.areaName);
  parts.push(`房间号: ${room.roomId}`);
  const head = parts.join(' · ');
  return extra ? `${head}\n${extra}` : head;
}

export function mapLiveRoomToPlex(
  room: LiveRoomSummary,
  store: Store,
  sec?: VirtualSection,
  opts?: { includeMedia?: boolean; introduction?: string },
): PlexNode {
  const ratingKey = store.getOrAssignRatingKey(makeLiveRoomId(room.platform, room.roomId));
  const pLabel = platformLabel(room.platform);
  const offlinePrefix = room.status === false ? '[未开播] ' : '';
  const title = `${offlinePrefix}[${pLabel}] ${room.userName || room.roomId} · ${room.title}`;
  const nowSec = Math.floor(Date.now() / 1000);

  const node: PlexNode = {
    _tag: 'Video',
    ratingKey: String(ratingKey),
    key: `/library/metadata/${ratingKey}`,
    guid: `live://${room.platform}/${room.roomId}`,
    type: 'movie',
    title,
    originalTitle: `${room.platform}:${room.roomId}`,
    studio: `${pLabel}直播`,
    summary: buildLiveSummaryText(room, opts?.introduction),
    duration: LIVE_SYNTHETIC_DURATION_MS,
    addedAt: nowSec,
    updatedAt: nowSec,
    thumb: `/library/metadata/${ratingKey}/thumb/fit2`,
    art: `/library/metadata/${ratingKey}/art`,
    viewCount: 0,
    contentRating: `${pLabel}直播`,
    librarySectionID: sec?.sectionId,
    librarySectionTitle: sec?.title,
    librarySectionUUID: sec?.uuid,
    Genre: room.areaName ? [{ tag: room.areaName }] : [{ tag: `${pLabel}直播` }],
  };

  if (opts?.includeMedia) {
    node.Media = [
      {
        id: ratingKey,
        duration: LIVE_SYNTHETIC_DURATION_MS,
        bitrate: 6000,
        width: 1920,
        height: 1080,
        aspectRatio: 1.78,
        audioChannels: 2,
        audioCodec: 'aac',
        videoCodec: 'h264',
        videoResolution: '1080',
        container: 'mp4',
        Part: [
          {
            id: ratingKey,
            key: `/library/parts/${ratingKey}`,
            duration: LIVE_SYNTHETIC_DURATION_MS,
            container: 'mp4',
            Stream: [
              {
                id: makeStreamId(ratingKey, 0),
                streamType: 1,
                codec: 'h264',
                index: 0,
                default: true,
                width: 1920,
                height: 1080,
                displayTitle: '1080P (Live)',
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
            ],
          },
        ],
      },
    ];
  }

  return node;
}
