/**
 * Multi-level cache implementation
 * Memory LRU cache (primary) + Redis (secondary)
 */

import { ICache, CacheConfig, CacheStats } from '../types.js';
import { Redis } from 'ioredis';

/**
 * LRU Cache implementation for memory
 */
export class LRUCache<K, V> {
  private cache = new Map<K, { value: V; expiresAt: number }>();
  private readonly maxSize: number;
  private readonly defaultTtlMs: number;
  private hits = 0;
  private misses = 0;

  constructor(maxSize: number, defaultTtlMs: number) {
    this.maxSize = maxSize;
    this.defaultTtlMs = defaultTtlMs;
  }

  get(key: K): V | null {
    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    // Check expiration
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.misses++;
      return null;
    }

    // Move to end (most recently used)
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.hits++;
    return entry.value;
  }

  set(key: K, value: V, ttlMs?: number): void {
    // Refresh-in-place first, then evict only if we still need room. The
    // previous order checked capacity before writing, so updating an existing
    // key at capacity evicted a *different* entry and then dropped the refreshed
    // one on the next insert.
    const existing = this.cache.get(key);
    if (existing !== undefined) {
      this.cache.delete(key);
    } else {
      while (this.cache.size >= this.maxSize) {
        const firstKey = this.cache.keys().next().value;
        if (firstKey === undefined) break;
        this.cache.delete(firstKey);
      }
    }

    const expiresAt = Date.now() + (ttlMs ?? this.defaultTtlMs);
    this.cache.set(key, { value, expiresAt });
  }

  delete(key: K): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }

  size(): number {
    return this.cache.size;
  }

  getStats() {
    const total = this.hits + this.misses;
    return {
      size: this.cache.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? this.hits / total : 0,
    };
  }

  // Cleanup expired entries
  cleanup(): number {
    const now = Date.now();
    let removed = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

/**
 * Memory cache implementation
 */
export class MemoryCache implements ICache {
  private cache: LRUCache<string, unknown>;
  private cleanupInterval?: NodeJS.Timeout;
  private readonly enabled: boolean;

  constructor(config: CacheConfig['memory']) {
    this.cache = new LRUCache(config.maxSize, config.ttlMs);
    this.enabled = config.enabled !== false;

    // Periodic cleanup of expired entries
    if (config.ttlMs > 0 && this.enabled) {
      this.cleanupInterval = setInterval(() => {
        this.cache.cleanup();
      }, Math.min(config.ttlMs, 60000)); // Cleanup at most every minute
      // Never keep the host process alive just for cache housekeeping.
      this.cleanupInterval.unref?.();
    }
  }

  async get(key: string): Promise<unknown | null> {
    // `enabled: false` must mean the cache is inert, not merely unindexed.
    if (!this.enabled) return null;
    return this.cache.get(key);
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    if (!this.enabled) return;
    this.cache.set(key, value, ttlMs);
  }

  async delete(key: string): Promise<void> {
    this.cache.delete(key);
  }

  async clear(): Promise<void> {
    this.cache.clear();
  }

  async getStats(): Promise<CacheStats> {
    const stats = this.cache.getStats();
    return {
      memorySize: stats.size,
      hits: stats.hits,
      misses: stats.misses,
      hitRate: stats.hitRate,
    };
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    this.cache.clear();
  }
}

/**
 * Redis cache implementation
 */
export class RedisCache implements ICache {
  private client: Redis;
  private readonly keyPrefix: string;
  private readonly defaultTtlMs: number;
  private hits = 0;
  private misses = 0;

  constructor(config: NonNullable<CacheConfig['redis']>) {
    this.keyPrefix = config.keyPrefix;
    this.defaultTtlMs = config.ttlMs;

    this.client = new Redis({
      host: config.host,
      port: config.port,
      password: config.password,
      db: config.db,
      retryStrategy: (times: number) => {
        if (times > (config.maxRetriesPerRequest ?? 3)) {
          return null; // Stop retrying
        }
        return Math.min(times * 200, 2000);
      },
      connectTimeout: config.connectionTimeoutMs,
      maxRetriesPerRequest: config.maxRetriesPerRequest,
      lazyConnect: true,
    });

    this.client.on('error', (err: Error) => {
      // Error handling - cache will gracefully degrade
      console.error('[RedisCache] Connection error:', err.message);
    });
  }

  async connect(): Promise<void> {
    if (this.client.status === 'wait') {
      await this.client.connect();
    }
  }

  private getKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async get(key: string): Promise<unknown | null> {
    try {
      await this.connect();
      const value = await this.client.get(this.getKey(key));
      if (value === null) {
        this.misses++;
        return null;
      }
      this.hits++;
      return JSON.parse(value);
    } catch (error) {
      // On error, treat as miss and let memory cache handle it
      this.misses++;
      return null;
    }
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    try {
      await this.connect();
      const ttlSeconds = Math.ceil((ttlMs ?? this.defaultTtlMs) / 1000);
      await this.client.setex(this.getKey(key), ttlSeconds, JSON.stringify(value));
    } catch (error) {
      // Silently fail - memory cache will handle
      console.error('[RedisCache] Set error:', error);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.connect();
      await this.client.del(this.getKey(key));
    } catch (error) {
      console.error('[RedisCache] Delete error:', error);
    }
  }

  async clear(): Promise<void> {
    try {
      await this.connect();
      const keys = await this.client.keys(`${this.keyPrefix}*`);
      if (keys.length > 0) {
        await this.client.del(...keys);
      }
    } catch (error) {
      console.error('[RedisCache] Clear error:', error);
    }
  }

  async getStats(): Promise<CacheStats> {
    let redisSize = 0;
    try {
      await this.connect();
      const keys = await this.client.keys(`${this.keyPrefix}*`);
      redisSize = keys.length;
    } catch {
      // Ignore errors
    }

    const total = this.hits + this.misses;
    return {
      memorySize: 0,
      redisSize,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? this.hits / total : 0,
    };
  }

  async disconnect(): Promise<void> {
    await this.client.quit();
  }
}

/**
 * Multi-level cache (Memory + Redis)
 */
export class MultiLevelCache implements ICache {
  private readonly memoryCache: MemoryCache;
  private readonly redisCache: RedisCache | null;
  private readonly config: CacheConfig;

  constructor(config: CacheConfig) {
    this.config = config;
    this.memoryCache = new MemoryCache(config.memory);

    // `redis` is optional: a memory-only cache config must not crash here.
    if (config.redis?.enabled) {
      this.redisCache = new RedisCache(config.redis);
    } else {
      this.redisCache = null;
    }
  }

  async get(key: string): Promise<unknown | null> {
    // Try memory cache first. A `null` means "miss", so the presence test is
    // `undefined`/explicit-miss aware: a stored `null` value is a legitimate hit
    // and must not be re-read from Redis every time.
    const memoryResult = await this.memoryCache.get(key);
    if (memoryResult !== null && memoryResult !== undefined) {
      return memoryResult;
    }

    // Try Redis cache
    if (this.redisCache) {
      const redisResult = await this.redisCache.get(key);
      if (redisResult !== null) {
        // Populate memory cache for faster subsequent access
        await this.memoryCache.set(key, redisResult);
        return redisResult;
      }
    }

    return null;
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    // Write to both caches
    await this.memoryCache.set(key, value, ttlMs);

    if (this.redisCache) {
      await this.redisCache.set(key, value, ttlMs);
    }
  }

  async delete(key: string): Promise<void> {
    await this.memoryCache.delete(key);
    if (this.redisCache) {
      await this.redisCache.delete(key);
    }
  }

  async clear(): Promise<void> {
    await this.memoryCache.clear();
    if (this.redisCache) {
      await this.redisCache.clear();
    }
  }

  async getStats(): Promise<CacheStats> {
    const memoryStats = await this.memoryCache.getStats();
    let redisStats: CacheStats = { memorySize: 0, hits: 0, misses: 0, hitRate: 0 };

    if (this.redisCache) {
      redisStats = await this.redisCache.getStats();
    }

    const totalHits = memoryStats.hits + redisStats.hits;
    const totalMisses = memoryStats.misses + redisStats.misses;
    const total = totalHits + totalMisses;

    return {
      memorySize: memoryStats.memorySize,
      redisSize: redisStats.redisSize,
      hits: totalHits,
      misses: totalMisses,
      hitRate: total > 0 ? totalHits / total : 0,
    };
  }

  /**
   * Get memory cache instance for direct access
   */
  getMemoryCache(): MemoryCache {
    return this.memoryCache;
  }

  /**
   * Get Redis cache instance for direct access
   */
  getRedisCache(): RedisCache | null {
    return this.redisCache;
  }

  /**
   * Cleanup resources
   */
  async destroy(): Promise<void> {
    this.memoryCache.destroy();
    if (this.redisCache) {
      await this.redisCache.disconnect();
    }
  }
}

/**
 * Cache factory
 */
export function createCache(config: CacheConfig): ICache {
  return new MultiLevelCache(config);
}
