export interface BilibiliAuthState {
  enabled: boolean;
  sessdata?: string;
  biliJct?: string;
  dedeUserId?: string;
  refreshToken?: string;
  buvid3?: string;
  buvid4?: string;
  uid?: number;
  uname?: string;
  face?: string;
  vipType?: number;
  vipStatus?: number;
  vipLabel?: string;
  preferQuality?: number;
  updatedAt?: string;
}

export interface BilibiliPublicStatus {
  enabled: boolean;
  configEnabled: boolean;
  loggedIn: boolean;
  uid?: number;
  uname?: string;
  face?: string;
  vipType?: number;
  vipStatus?: number;
  vipLabel?: string;
  preferQuality?: number;
  sectionId?: number;
  updatedAt?: string;
}

export interface BiliVideoSummary {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  desc: string;
  pic: string;
  durationSec: number;
  pubdate: number;
  ownerName: string;
  ownerMid: number;
  viewCount: number;
  tname?: string;
  pagesCount?: number;
}

export interface BiliPage {
  cid: number;
  page: number;
  part: string;
  durationSec: number;
}

export interface BiliVideoDetail extends BiliVideoSummary {
  pages: BiliPage[];
  dimension?: { width: number; height: number };
}

export interface BiliSegmentBase {
  initialization?: string;
  Initialization?: string;
  indexRange?: string;
  index_range?: string;
}

export interface BiliDashStream {
  id: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
  bandwidth: number;
  mimeType?: string;
  mime_type?: string;
  codecs: string;
  width?: number;
  height?: number;
  frameRate?: string;
  frame_rate?: string;
  sar?: string;
  codecid?: number;
  segmentBase?: BiliSegmentBase;
  SegmentBase?: BiliSegmentBase;
}

export interface BiliNormalizedStream {
  id: number;
  urls: string[];
  bandwidth: number;
  mimeType: string;
  codecs: string;
  width: number;
  height: number;
  frameRate: string;
  codecid: number;
  initRange: string;
  indexRange: string;
}

export interface BiliPlayUrlResult {
  quality: number;
  format: string;
  timelength: number;
  acceptQuality?: number[];
  acceptDescription?: string[];
  dash?: {
    duration: number;
    minBufferTime?: number;
    video?: BiliDashStream[];
    audio?: BiliDashStream[];
    dolby?: { audio?: BiliDashStream[] | null };
    flac?: { audio?: BiliDashStream | null };
  };
  durl?: Array<{
    order: number;
    length: number;
    size: number;
    url: string;
    backup_url?: string[];
  }>;
}

export interface BiliQrGenerateResult {
  qrcodeKey: string;
  url: string;
  svg: string;
}

export interface BiliQrPollResult {
  status: 'waiting' | 'scanned' | 'expired' | 'confirmed' | 'error';
  code: number;
  message: string;
  user?: BilibiliPublicStatus;
}

export interface BiliSubtitleTrack {
  id: string;
  lan: string;
  lanDoc: string;
  subtitleUrl: string;
  isAi: boolean;
}

export interface BiliSubtitleCue {
  from: number;
  to: number;
  content: string;
}
