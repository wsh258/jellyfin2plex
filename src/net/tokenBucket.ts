export interface BucketLimit {
  burst: number;
  /** How long it takes to gain one. */
  refillMs: number;
}

export interface Bucket {
  left: number;
  at: number;
}

/** The bucket as it stands now; a new one is full. */
export function refill(bucket: Bucket | undefined, limit: BucketLimit, now: number): Bucket {
  if (!bucket) return { left: limit.burst, at: now };
  const gained = Math.max(0, now - bucket.at) / limit.refillMs;
  return { left: Math.min(limit.burst, bucket.left + gained), at: now };
}

/** One bucket per client address, forgetting the quietest so that the number stays bounded. */
export class AddressBuckets {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: BucketLimit,
    private readonly max: number,
  ) {}

  get(address: string, now: number): Bucket {
    return refill(this.buckets.get(address), this.limit, now);
  }

  set(address: string, bucket: Bucket): void {
    // Re-inserted, so that the first entry is the address which has been quiet for longest.
    this.buckets.delete(address);
    this.buckets.set(address, bucket);
    if (this.buckets.size > this.max) this.buckets.delete(this.buckets.keys().next().value!);
  }

  clear(): void {
    this.buckets.clear();
  }
}
