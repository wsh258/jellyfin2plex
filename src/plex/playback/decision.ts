import { isImageSubtitleCodec } from '../mapper.js';

export type ClientKind = 'playstation' | 'web' | 'native';

export interface DecisionInput {
  container: string;
  videoCodec: string;
  audioCodec: string;
  audioChannels: number;
  selectedSubtitleCodec?: string;
  selectedSubtitleIsExternal?: boolean;
  directPlayRequested: boolean;
  directStreamRequested: boolean;
  protocol: 'http' | 'hls' | 'dash';
  subtitlesMode: string; // auto | burn | sidecar | none | embedded
  maxVideoBitrateKbps?: number;
  sourceBitrateKbps?: number;
  platform: string;
  product: string;
  device: string;
  profileName: string;
  preferAssSidecar?: boolean;
  isRemoteStrm?: boolean;
}

export interface PlaybackDecision {
  kind: 'directplay' | 'transcode';
  videoDecision: 'directplay' | 'copy' | 'transcode';
  audioDecision: 'directplay' | 'copy' | 'transcode';
  subtitleDecision: 'none' | 'sidecar' | 'burn' | 'copy';
  targetContainer: string;
  targetVideoCodec: string;
  targetAudioCodec: string;
  targetProtocol: 'http' | 'hls' | 'dash';
  generalDecisionCode: number;
  generalDecisionText: string;
  directPlayDecisionCode?: number;
  directPlayDecisionText?: string;
  transcodeDecisionCode?: number;
  transcodeDecisionText?: string;
  burnSubtitles: boolean;
  reasons: string[];
}

export function classifyClient(
  platform: string,
  product: string,
  device: string,
  profileName: string,
): ClientKind {
  const hay = `${platform} ${product} ${device} ${profileName}`.toLowerCase();
  if (hay.includes('playstation') || hay.includes('ps5') || hay.includes('ps4') || hay.includes('sony')) {
    return 'playstation';
  }
  if (
    hay.includes('infuse') ||
    hay.includes('apple tv') ||
    hay.includes('tvos') ||
    hay.includes('ios') ||
    hay.includes('android') ||
    hay.includes('plex desktop') ||
    hay.includes('plex for mac') ||
    hay.includes('plex for windows') ||
    hay.includes('plex for linux') ||
    hay.includes('konvergo') ||
    hay.includes('kodi') ||
    hay.includes('pm4k') ||
    hay.includes('shield') ||
    hay.includes('fire tv') ||
    hay.includes('roku')
  ) {
    return 'native';
  }
  if (
    hay.includes('web') ||
    hay.includes('chrome') ||
    hay.includes('firefox') ||
    hay.includes('safari') ||
    hay.includes('edge') ||
    hay.includes('opera') ||
    hay.includes('browser')
  ) {
    return 'web';
  }
  // Default unknown TV/console apps safely to PlayStation-like MP4-first rules
  return 'playstation';
}

export function decidePlayback(input: DecisionInput): PlaybackDecision {
  const clientKind = classifyClient(input.platform, input.product, input.device, input.profileName);
  const reasons: string[] = [];

  const container = input.container.toLowerCase();
  const videoCodec = input.videoCodec.toLowerCase();
  const audioCodec = input.audioCodec.toLowerCase();
  const subCodec = input.selectedSubtitleCodec?.toLowerCase();

  let directPlayOk = input.directPlayRequested;
  if (!directPlayOk) {
    reasons.push('Direct play is disabled by client.');
  }

  let burnSubtitles = false;
  if (subCodec && input.subtitlesMode === 'burn' && !input.isRemoteStrm) {
    burnSubtitles = true;
    directPlayOk = false;
    reasons.push('Selected subtitle requires burn-in.');
  } else if (subCodec && isImageSubtitleCodec(subCodec) && clientKind !== 'native' && !input.isRemoteStrm) {
    burnSubtitles = true;
    directPlayOk = false;
    reasons.push(`Image subtitle (${subCodec}) requires burn-in on ${clientKind}.`);
  } else if (
    subCodec &&
    (subCodec === 'ass' || subCodec === 'ssa') &&
    clientKind !== 'native' &&
    !input.preferAssSidecar &&
    input.subtitlesMode !== 'sidecar' &&
    input.subtitlesMode !== 'none'
  ) {
    burnSubtitles = true;
    directPlayOk = false;
    reasons.push(`ASS subtitle (${subCodec}) requires burn-in on ${clientKind} to preserve styling and fonts.`);
  }

  const bitrateExceeded =
    !input.isRemoteStrm &&
    Boolean(
      input.maxVideoBitrateKbps &&
        input.sourceBitrateKbps &&
        input.sourceBitrateKbps > input.maxVideoBitrateKbps * 1.15,
    );
  if (bitrateExceeded) {
    directPlayOk = false;
    reasons.push(`Source bitrate ${input.sourceBitrateKbps} kbps exceeds limit ${input.maxVideoBitrateKbps} kbps.`);
  }

  if (directPlayOk) {
    if (clientKind === 'playstation') {
      if (container !== 'mp4') {
        directPlayOk = false;
        reasons.push(`PlayStation client prefers mp4 for direct play (got ${container}).`);
      }
      if (!['h264', 'hevc'].includes(videoCodec)) {
        directPlayOk = false;
        reasons.push(`Video codec ${videoCodec} not direct-playable on PlayStation.`);
      }
      if (!['aac', 'ac3', 'eac3', 'mp3'].includes(audioCodec)) {
        directPlayOk = false;
        reasons.push(`Audio codec ${audioCodec} not direct-playable on PlayStation.`);
      }
    } else if (clientKind === 'web') {
      if (container !== 'mp4') {
        directPlayOk = false;
        reasons.push(`Web client requires mp4 container for direct play (got ${container}).`);
      }
      if (videoCodec !== 'h264') {
        directPlayOk = false;
        reasons.push(`Web client requires h264 for direct play (got ${videoCodec}).`);
      }
      if (!['aac', 'mp3', 'opus'].includes(audioCodec)) {
        directPlayOk = false;
        reasons.push(`Web client cannot direct play audio codec ${audioCodec}.`);
      }
    } else {
      // Native clients (Infuse, Apple TV, Android TV, Desktop, Kodi)
      if (!['mp4', 'mkv', 'mpegts', 'webm', 'avi'].includes(container)) {
        directPlayOk = false;
        reasons.push(`Container ${container} not direct-playable.`);
      }
      if (['rv40', 'rv30', 'rv20', 'rv10', 'wmv1', 'wmv2', 'wmv3', 'vc1'].includes(videoCodec)) {
        directPlayOk = false;
        reasons.push(`Legacy video codec ${videoCodec} not direct-playable.`);
      }
      if (['cook', 'sipr', 'ra_144', 'ra_288', 'atrac3'].includes(audioCodec)) {
        directPlayOk = false;
        reasons.push(`Legacy audio codec ${audioCodec} not direct-playable.`);
      }
    }
  }

  if (directPlayOk) {
    return {
      kind: 'directplay',
      videoDecision: 'directplay',
      audioDecision: 'directplay',
      subtitleDecision: subCodec ? (input.selectedSubtitleIsExternal ? 'sidecar' : 'copy') : 'none',
      targetContainer: container,
      targetVideoCodec: videoCodec,
      targetAudioCodec: audioCodec,
      targetProtocol: 'http',
      generalDecisionCode: 1000,
      generalDecisionText: 'Direct play OK.',
      burnSubtitles: false,
      reasons: [],
    };
  }

  // Decide video/audio copy vs transcode for remux/transcode session.
  const canCopyVideo =
    !burnSubtitles &&
    (clientKind === 'web'
      ? videoCodec === 'h264'
      : ['h264', 'hevc'].includes(videoCodec)) &&
    !bitrateExceeded;

  const targetProtocol = input.protocol === 'dash' ? 'dash' : input.protocol === 'http' ? 'http' : 'hls';
  const canCopyAudio =
    targetProtocol === 'hls'
      ? clientKind === 'web'
        ? audioCodec === 'aac'
        : ['aac', 'ac3', 'eac3', 'mp3'].includes(audioCodec)
      : clientKind === 'web'
        ? ['aac', 'opus'].includes(audioCodec)
        : clientKind === 'playstation'
          ? ['aac', 'ac3', 'eac3'].includes(audioCodec)
          : ['aac', 'ac3', 'eac3', 'dca', 'flac', 'opus'].includes(audioCodec);

  const targetContainer = targetProtocol === 'dash' ? 'mp4' : targetProtocol === 'http' ? 'mkv' : 'mpegts';
  const targetVideoCodec = canCopyVideo ? videoCodec : 'h264';
  const targetAudioCodec = canCopyAudio ? audioCodec : 'aac';

  return {
    kind: 'transcode',
    videoDecision: canCopyVideo ? 'copy' : 'transcode',
    audioDecision: canCopyAudio ? 'copy' : 'transcode',
    subtitleDecision: burnSubtitles ? 'burn' : subCodec && !isImageSubtitleCodec(subCodec) ? 'sidecar' : 'none',
    targetContainer,
    targetVideoCodec,
    targetAudioCodec,
    targetProtocol,
    generalDecisionCode: 1001,
    generalDecisionText: 'Direct play not available; Conversion OK.',
    directPlayDecisionCode: 3000,
    directPlayDecisionText: reasons[0] ?? 'App cannot direct play this item.',
    transcodeDecisionCode: 1001,
    transcodeDecisionText: 'Direct play not available; Conversion OK.',
    burnSubtitles,
    reasons,
  };
}
