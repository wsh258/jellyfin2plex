import type { AppConfig } from '../config.js';
import type { BilibiliClient } from '../bilibili/client.js';
import type { LiveAggregatorClient } from '../live/client.js';
import type { JellyfinClient } from '../jellyfin/client.js';
import type { PlexRegistrar } from '../plextv/registrar.js';
import type { Store } from '../store.js';

export interface ActiveSessionInfo {
  sessionId: string;
  ratingKey: string;
  jellyfinId: string;
  title: string;
  clientId: string;
  product: string;
  platform: string;
  state: 'playing' | 'paused' | 'buffering';
  positionMs: number;
  durationMs: number;
  updatedAt: number;
  mode: 'directplay' | 'hls' | 'dash';
}

export interface PlexDeps {
  config: AppConfig;
  store: Store;
  jellyfin: JellyfinClient;
  bilibili: BilibiliClient;
  live: LiveAggregatorClient;
  registrar: PlexRegistrar;
  activeSessions: Map<string, ActiveSessionInfo>;
}

export const PLEX_LIBRARY_IDENTIFIER = 'com.plexapp.plugins.library';
export const TRANSCODER_VIDEO_BITRATES = '64,96,208,320,720,1500,2000,3000,4000,8000,10000,12000,20000';
export const TRANSCODER_VIDEO_QUALITIES = '0,1,2,3,4,5,6,7,8,9,10,11,12';
export const TRANSCODER_VIDEO_RESOLUTIONS = '128,128,160,240,320,480,768,720,720,1080,1080,1080,1080';

export const CLIENT_PROFILE_NAMES = [
  'Android',
  'Chrome',
  'Chromecast',
  'Firefox',
  'Generic',
  'HTML TV App',
  'Konvergo',
  'Microsoft Edge',
  'PlayStation 3 App',
  'PlayStation 4 App',
  'Plex Desktop',
  'Plexamp',
  'Roku',
  'Safari',
  'Samsung',
  'Samsung Tizen',
  'Universal Mobile',
  'Universal TV',
  'Web',
  'Windows',
  'Xbox One',
  'iOS',
  'tvOS',
];
