import crypto from 'node:crypto';

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

export const ACCESS_CONTEXT_CACHE_TTL_MS = 1_000;

export const createAccessContextCacheKey = (subject: string, token: string): string =>
  crypto.createHash('sha256').update(`${subject}\0${token}`).digest('hex');

export class AccessContextCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(
    private readonly ttlMs = ACCESS_CONTEXT_CACHE_TTL_MS,
    private readonly maxEntries = 1_000,
    private readonly now: () => number = Date.now,
  ) {}

  getOrLoad(key: string, load: () => Promise<T>, maxAgeMs = this.ttlMs): Promise<T> {
    const now = this.now();
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > now) {
      return Promise.resolve(entry.value);
    }
    if (entry) this.entries.delete(key);

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const request = load().then((value) => {
      const ageMs = Math.min(this.ttlMs, maxAgeMs);
      if (ageMs > 0) {
        this.removeExpiredEntries();
        if (this.entries.size >= this.maxEntries) {
          const oldestKey = this.entries.keys().next().value;
          if (oldestKey !== undefined) this.entries.delete(oldestKey);
        }
        this.entries.set(key, { value, expiresAt: this.now() + ageMs });
      }
      return value;
    }).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, request);
    return request;
  }

  private removeExpiredEntries(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}
