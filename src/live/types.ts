export type LivePlatform = 'douyu' | 'huya' | 'douyin';

export interface LiveRoomSummary {
  platform: LivePlatform;
  roomId: string;
  title: string;
  userName: string;
  cover: string;
  online: number;
  areaName?: string;
  status?: boolean;
}

export interface LiveRoomDetail extends LiveRoomSummary {
  status: boolean;
  avatar?: string;
  introduction?: string;
  url: string;
}

export interface LiveStreamCandidate {
  url: string;
  headers?: Record<string, string>;
  format: 'flv' | 'hls';
  quality?: string;
}

export interface LiveFavorite {
  platform: LivePlatform;
  roomId: string;
  note?: string;
  addedAt: string;
}

export interface LivePersistedState {
  enabled: boolean;
  favorites: LiveFavorite[];
  douyinCookie?: string;
  updatedAt?: string;
}

export interface LivePublicStatus {
  enabled: boolean;
  configEnabled: boolean;
  favoriteCount: number;
  hasDouyinCookie: boolean;
  sectionId?: number;
  updatedAt?: string;
}
