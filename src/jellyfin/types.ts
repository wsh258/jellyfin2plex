export interface JellyfinSystemInfo {
  Id: string;
  ServerName: string;
  Version: string;
  OperatingSystem?: string;
}

export interface JellyfinUser {
  Id: string;
  Name: string;
  Policy?: {
    IsAdministrator?: boolean;
  };
}

export interface JellyfinMediaStream {
  Codec?: string;
  CodecTag?: string;
  Language?: string;
  Title?: string;
  DisplayTitle?: string;
  Type: 'Video' | 'Audio' | 'Subtitle' | 'EmbeddedImage' | 'Data' | string;
  Index: number;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsExternal?: boolean;
  IsHearingImpaired?: boolean;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
  BitRate?: number;
  BitDepth?: number;
  Width?: number;
  Height?: number;
  AspectRatio?: string;
  AverageFrameRate?: number;
  RealFrameRate?: number;
  Profile?: string;
  Level?: number;
  PixelFormat?: string;
  Channels?: number;
  ChannelLayout?: string;
  SampleRate?: number;
  VideoRange?: string;
  VideoRangeType?: string;
  DeliveryUrl?: string;
  Path?: string;
  IsAVC?: boolean;
  NalLengthSize?: string;
  RefFrames?: number;
}

export interface JellyfinMediaSource {
  Id: string;
  Name?: string;
  Path?: string;
  Protocol?: 'File' | 'Http' | 'Rtmp' | 'Rtsp' | 'Udp' | 'Rtp' | 'Ftp' | string;
  Container?: string;
  Size?: number;
  Bitrate?: number;
  RunTimeTicks?: number;
  IsRemote?: boolean;
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
  ETag?: string;
  MediaStreams?: JellyfinMediaStream[];
  RequiredHttpHeaders?: Record<string, string>;
}

export interface JellyfinPerson {
  Id?: string;
  Name: string;
  Role?: string;
  Type?: 'Actor' | 'Director' | 'Writer' | 'Producer' | string;
  PrimaryImageTag?: string;
}

export interface JellyfinStudio {
  Id?: string;
  Name: string;
}

export interface JellyfinUserData {
  PlaybackPositionTicks?: number;
  PlayCount?: number;
  IsFavorite?: boolean;
  Played?: boolean;
  LastPlayedDate?: string;
  UnplayedItemCount?: number;
  PlayedPercentage?: number;
}

export interface JellyfinItem {
  Id: string;
  Name: string;
  OriginalTitle?: string;
  SortName?: string;
  ServerId?: string;
  Type: 'CollectionFolder' | 'Folder' | 'Movie' | 'Series' | 'Season' | 'Episode' | 'BoxSet' | string;
  CollectionType?: 'movies' | 'tvshows' | 'music' | 'books' | 'playlists' | string | null;
  ParentId?: string;
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  SeasonName?: string;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  Overview?: string;
  Taglines?: string[];
  Genres?: string[];
  ProductionYear?: number;
  PremiereDate?: string;
  DateCreated?: string;
  OfficialRating?: string;
  CommunityRating?: number;
  CriticRating?: number;
  RunTimeTicks?: number;
  Container?: string;
  Path?: string;
  ProviderIds?: Record<string, string>;
  MediaSources?: JellyfinMediaSource[];
  MediaStreams?: JellyfinMediaStream[];
  People?: JellyfinPerson[];
  Studios?: JellyfinStudio[];
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
  ParentLogoImageTag?: string;
  SeriesPrimaryImageTag?: string;
  ParentThumbImageTag?: string;
  ChildCount?: number;
  RecursiveItemCount?: number;
  UserData?: JellyfinUserData;
  LocationType?: string;
}

export interface JellyfinItemsResponse {
  Items: JellyfinItem[];
  TotalRecordCount: number;
  StartIndex?: number;
}
