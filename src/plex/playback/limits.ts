import { decidePlayback, type DecisionInput, type PlaybackDecision } from './decision.js';

/** Upper bounds from a client's profile. Absent means no limit. */
export interface ProfileLimits {
  width?: number;
  height?: number;
  bitDepth?: number;
  videoBitrateKbps?: number;
  audioChannels?: number;
}

/** What a client's request says it can take, apart from the bitrate, which is in DecisionInput. */
export interface AskedLimits {
  profileExtra: string;
  /** As "1920x1080". */
  videoResolution?: string;
  maxAudioChannels?: number;
}

const LIMIT_NAMES: Record<string, keyof ProfileLimits> = {
  'video.width': 'width',
  'video.height': 'height',
  'video.bitdepth': 'bitDepth',
  'video.bitrate': 'videoBitrateKbps',
  'audio.channels': 'audioChannels',
};

/** The stricter of two limits. */
export function lowerLimit(a: number | undefined, b: number | undefined): number | undefined {
  if (!a || a <= 0) return b && b > 0 ? b : undefined;
  return b && b > 0 && b < a ? b : a;
}

/**
 * Reads the upper bounds in X-Plex-Client-Profile-Extra which apply to these codecs. Those on what video is
 * converted to (videoTranscodeTarget) count only for the protocol it is converted for; convertedFor is
 * undefined if the video is not converted.
 */
export function parseProfileLimits(
  profileExtra: string,
  videoCodec: string,
  audioCodec: string,
  convertedFor?: string,
): ProfileLimits {
  const out: ProfileLimits = {};
  for (const part of profileExtra.split('+')) {
    const m = part.trim().match(/^add-limitation\(([^)]*)\)$/i);
    if (!m) continue;
    const args = new URLSearchParams(m[1]);
    let codec: string;
    switch ((args.get('scope') ?? '').toLowerCase()) {
      case 'videocodec':
        codec = videoCodec;
        break;
      case 'videoaudiocodec':
        codec = audioCodec;
        break;
      case 'videotranscodetarget': {
        const protocol = (args.get('protocol') ?? '').toLowerCase();
        if (!convertedFor || (protocol && protocol !== '*' && protocol !== convertedFor)) continue;
        codec = videoCodec;
        break;
      }
      default:
        continue;
    }
    const scopeName = (args.get('scopeName') ?? '').toLowerCase();
    if (scopeName !== '*' && scopeName !== codec.toLowerCase()) continue;
    if ((args.get('type') ?? '').toLowerCase() !== 'upperbound') continue;
    const key = LIMIT_NAMES[(args.get('name') ?? '').toLowerCase()];
    if (key) out[key] = lowerLimit(out[key], Number.parseInt(args.get('value') ?? '', 10));
  }
  return out;
}

function parseResolution(raw: string | undefined): { width?: number; height?: number } {
  const [width, height] = (raw ?? '').toLowerCase().split('x').map((n) => Number.parseInt(n, 10));
  return width > 0 && height > 0 ? { width, height } : {};
}

/** Puts a profile's limits on top of those already there. A limit on one side alone leaves the other free. */
function withProfile(input: DecisionInput, limits: ProfileLimits): DecisionInput {
  const sized = limits.width || limits.height;
  return {
    ...input,
    maxWidth: sized ? lowerLimit(input.maxWidth, limits.width ?? input.sourceWidth) : input.maxWidth,
    maxHeight: sized ? lowerLimit(input.maxHeight, limits.height ?? input.sourceHeight) : input.maxHeight,
    maxBitDepth: lowerLimit(input.maxBitDepth, limits.bitDepth),
    maxVideoBitrateKbps: lowerLimit(input.maxVideoBitrateKbps, limits.videoBitrateKbps),
    maxAudioChannels: lowerLimit(input.maxAudioChannels, limits.audioChannels),
  };
}

/** decidePlayback, within the limits the client asks for. */
export function decideWithLimits(input: DecisionInput, asked: AskedLimits): PlaybackDecision {
  // Remote STRM media is deliberately never downgraded.
  if (input.isRemoteStrm) return decidePlayback(input);

  const size = parseResolution(asked.videoResolution);
  const limited = withProfile(
    { ...input, maxWidth: size.width, maxHeight: size.height, maxAudioChannels: asked.maxAudioChannels },
    parseProfileLimits(asked.profileExtra, input.videoCodec, input.audioCodec),
  );
  const decision = decidePlayback(limited);
  if (decision.kind === 'directplay') return decision;

  // What is converted comes out in another codec, whose limits hold too.
  const convertVideo = decision.videoDecision === 'transcode';
  // Burning subtitles in converts the sound too.
  const convertAudio = decision.audioDecision === 'transcode' || decision.burnSubtitles;
  return decidePlayback(
    withProfile(
      limited,
      parseProfileLimits(
        asked.profileExtra,
        convertVideo ? 'h264' : input.videoCodec,
        convertAudio ? 'aac' : input.audioCodec,
        convertVideo ? decision.targetProtocol : undefined,
      ),
    ),
  );
}

/** The size to be sent: scaled down to fit the decision's limit, with its shape kept and both sides even. */
export function scaledSize(
  decision: PlaybackDecision,
  width: number,
  height: number,
): { width: number; height: number } {
  if (!decision.maxWidth || !decision.maxHeight || width <= 0 || height <= 0) return { width, height };
  const scale = Math.min(1, decision.maxWidth / width, decision.maxHeight / height);
  const even = (n: number) => Math.round((n * scale) / 2) * 2;
  return { width: even(width), height: even(height) };
}

/**
 * What to convert sound to for DASH under a limit on the whole stream. A low limit is mostly left to the
 * picture.
 */
export function convertedAudioBitrate(limitBps: number | undefined): number {
  return Math.max(lowerLimit(384_000, limitBps && Math.floor(limitBps / 5)) ?? 384_000, 32_000);
}

/**
 * The video's bitrate within a limit on the whole stream. A player may add up the bitrates in a DASH manifest
 * and refuse one which comes to more than it asked for. The video keeps at least half.
 */
export function videoShare(videoBps: number, limitBps: number | undefined, audioBps: number): number {
  if (!limitBps) return videoBps;
  return Math.min(videoBps, Math.max(limitBps - audioBps, Math.floor(limitBps / 2)));
}
