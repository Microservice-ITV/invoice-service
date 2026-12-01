import { createClient } from 'redis';
import env from '@/config/env';
import logger from '@/utils/logger';

const GENERATION_KEY = 'invoice-cache:generation';

type InvoiceCacheStore = {
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  incr(key: string): Promise<number>;
};

const redisClient = env.REDIS_URL
  ? createClient({
    url: env.REDIS_URL,
    socket: {
      connectTimeout: 1_000,
      reconnectStrategy: (retries) => (retries < 1 ? 250 : false),
    },
  })
  : null;

redisClient?.on('error', (error) => {
  logger.warn('Invoice Redis client error', { error: error.message });
});

const redisStore: InvoiceCacheStore | null = redisClient
  ? {
    get: (key) => redisClient.get(key),
    mGet: (keys) => redisClient.mGet(keys),
    set: (key, value, options) => redisClient.set(key, value, options),
    incr: (key) => redisClient.incr(key),
  }
  : null;

let connectionPromise: Promise<boolean> | null = null;
let redisUnavailableUntil = 0;
const CACHE_READ_TIMEOUT_MS = 50;
const CACHE_INVALIDATION_BYPASS_MS = 65_000;
const LOCAL_CACHE_MAX_ENTRIES = 500;
const LOCAL_CACHE_TTL_SAFETY_MARGIN_MS = 1_000;

type LocalCacheEntry = {
  value: string;
  expiresAt: number;
};

const getRedisStore = async (): Promise<InvoiceCacheStore | null> => {
  if (
    !redisClient
    || !redisStore
    || Date.now() < redisUnavailableUntil
  ) return null;
  if (redisClient.isReady) return redisStore;
  if (redisClient.isOpen) return null;

  if (!connectionPromise) {
    connectionPromise = redisClient.connect()
      .then(() => redisClient.isReady)
      .catch((error: unknown) => {
        redisUnavailableUntil = Date.now() + 5_000;
        logger.warn('Invoice Redis connection failed; using the database', {
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      })
      .finally(() => {
        connectionPromise = null;
      });
  }

  return null;
};

export class InvoiceCacheService {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly localCache = new Map<string, LocalCacheEntry>();
  private cacheBypassUntil = 0;

  constructor(
    private readonly storeProvider: () => Promise<InvoiceCacheStore | null> = getRedisStore,
  ) {}

  async getOrLoad<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    return this.getOrLoadInternal(key, ttlSeconds, load);
  }

  private async getOrLoadInternal<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    let store = await this.getStore();
    let version = '0';
    let versionKnown = false;

    if (store) {
      const storeForRead = store;
      try {
        const cached = await this.readWithTimeout(
          () => storeForRead.mGet([GENERATION_KEY, this.valueKeyFor(key)]),
        );
        if ('timedOut' in cached) {
          const generation = await this.readWithTimeout(
            () => storeForRead.get(GENERATION_KEY),
          );
          if (!('timedOut' in generation)) {
            version = generation.value ?? '0';
            versionKnown = true;
            const localValue = this.getLocalValue(this.keyFor(version, key));
            if (localValue !== null) {
              try {
                return JSON.parse(localValue) as T;
              } catch (error) {
                this.localCache.delete(this.keyFor(version, key));
                logger.warn('Invalid local invoice cache value; refreshing from the database', {
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
          }
          store = null;
        } else {
          if (cached.value.length !== 2) {
            throw new Error('Invalid invoice cache multi-read response');
          }
          const [generation, cachedValue] = cached.value;
          version = generation ?? '0';
          versionKnown = true;
          if (cachedValue !== null) {
            try {
              const entry: unknown = JSON.parse(cachedValue);
              if (
                typeof entry === 'object'
                && entry !== null
                && 'version' in entry
                && 'value' in entry
                && typeof entry.value === 'string'
              ) {
                if (entry.version === version) {
                  return JSON.parse(entry.value) as T;
                }
              } else {
                logger.warn('Invalid invoice cache value; refreshing from the database');
              }
            } catch (error) {
              logger.warn('Invalid invoice cache value; refreshing from the database', {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      } catch (error) {
        logger.warn('Invoice Redis read failed; using the database', {
          error: error instanceof Error ? error.message : String(error),
        });
        store = null;
      }
    }

    const cacheKey = versionKnown ? this.keyFor(version, key) : `offline:${key}`;
    const pending = this.inFlight.get(cacheKey);
    if (pending) return pending as Promise<T>;

    const request = load().then((value) => {
      if (!store) {
        this.inFlight.delete(cacheKey);
        return value;
      }

      try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          this.inFlight.delete(cacheKey);
          return value;
        }
        const storedValue = JSON.stringify({ version, value: serialized });
        const localExpiresAt = Date.now()
          + ttlSeconds * 1_000
          - LOCAL_CACHE_TTL_SAFETY_MARGIN_MS;
        void store.set(this.valueKeyFor(key), storedValue, { EX: ttlSeconds })
          .then(() => {
            if (localExpiresAt > Date.now()) {
              this.setLocalValue(cacheKey, serialized, localExpiresAt);
            }
          })
          .catch((error: unknown) => {
            logger.warn('Invoice Redis write failed; returning database result', {
              error: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(() => this.inFlight.delete(cacheKey));
      } catch (error) {
        logger.warn('Invoice Redis write failed; returning database result', {
          error: error instanceof Error ? error.message : String(error),
        });
        this.inFlight.delete(cacheKey);
      }
      return value;
    }, (error: unknown) => {
      this.inFlight.delete(cacheKey);
      throw error;
    });

    this.inFlight.set(cacheKey, request);
    return request;
  }

  async invalidate(): Promise<void> {
    const store = await this.getStore();
    if (!store) {
      this.cacheBypassUntil = Math.max(this.cacheBypassUntil, Date.now() + CACHE_INVALIDATION_BYPASS_MS);
      return;
    }
    try {
      await store.incr(GENERATION_KEY);
    } catch (error) {
      this.cacheBypassUntil = Math.max(this.cacheBypassUntil, Date.now() + CACHE_INVALIDATION_BYPASS_MS);
      logger.warn('Invoice Redis invalidation failed; bypassing cache reads', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async close(): Promise<void> {
    if (!redisClient?.isReady) return;
    try {
      await redisClient.quit();
    } catch (error) {
      logger.warn('Invoice Redis shutdown failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  initialize(): void {
    void this.getStore();
  }

  private async getStore(): Promise<InvoiceCacheStore | null> {
    if (Date.now() < this.cacheBypassUntil) return null;
    try {
      return await this.storeProvider();
    } catch (error) {
      logger.warn('Invoice Redis unavailable; using the database', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private keyFor(version: string, key: string): string {
    return `invoice-cache:${version}:${key}`;
  }

  private valueKeyFor(key: string): string {
    return `invoice-cache:value:${key}`;
  }

  private getLocalValue(key: string): string | null {
    const entry = this.localCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.localCache.delete(key);
      return null;
    }

    this.localCache.delete(key);
    this.localCache.set(key, entry);
    return entry.value;
  }

  private setLocalValue(key: string, value: string, expiresAt: number): void {
    for (const [cachedKey, entry] of this.localCache) {
      if (entry.expiresAt <= Date.now()) this.localCache.delete(cachedKey);
    }
    if (this.localCache.size >= LOCAL_CACHE_MAX_ENTRIES && !this.localCache.has(key)) {
      const oldestKey = this.localCache.keys().next().value;
      if (oldestKey !== undefined) this.localCache.delete(oldestKey);
    }
    this.localCache.delete(key);
    this.localCache.set(key, { value, expiresAt });
  }

  private async readWithTimeout<T>(
    read: () => Promise<T>,
  ): Promise<{ value: T } | { timedOut: true }> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read().then((value) => ({ value })),
        new Promise<{ timedOut: true }>((resolve) => {
          timeoutId = setTimeout(() => resolve({ timedOut: true }), CACHE_READ_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }
}

export const invoiceCacheService = new InvoiceCacheService();
