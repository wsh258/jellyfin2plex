export const DEFAULT_MAX_TRANSCODES = 8;

export class TranscodeLimitError extends Error {
  constructor() {
    super('Too many transcodes running');
  }
}

export interface RunningTranscode {
  owner: string;
  lastAccess: number;
  stop: () => void;
}

export interface TranscodeHolder {
  runningTranscodes(): RunningTranscode[];
}

/**
 * Bounds how many local ffmpeg sessions there are, across the managers which hold them, so that one
 * client cannot start them without end. Nobody may have more than half, so that one cannot take it all.
 */
export class TranscodeSlots {
  max = DEFAULT_MAX_TRANSCODES;
  private readonly holders = new Set<TranscodeHolder>();

  add(holder: TranscodeHolder): void {
    this.holders.add(holder);
  }

  remove(holder: TranscodeHolder): void {
    this.holders.delete(holder);
  }

  /**
   * Makes room for a new session, which the caller must record before yielding. An owner at their share
   * loses their least recently used one; if others have filled every slot, TranscodeLimitError is thrown.
   */
  claim(owner: string): void {
    const running = [...this.holders].flatMap((holder) => holder.runningTranscodes());
    const own = running.filter((t) => t.owner === owner).sort((a, b) => a.lastAccess - b.lastAccess);
    const excess = own.length + 1 - Math.ceil(this.max / 2);
    if (excess > 0) {
      for (const transcode of own.slice(0, excess)) transcode.stop();
    } else if (running.length >= this.max) {
      throw new TranscodeLimitError();
    }
  }
}
