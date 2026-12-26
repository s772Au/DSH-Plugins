/**
 * Zod validation schemas for awk-search configuration
 * Provides runtime validation for configuration objects
 */

import { z } from 'zod';

/**
 * Search options schema
 */
export const SearchOptionsSchema = z.object({
  maxResults: z.number().int().positive().optional(),
  depth: z.enum(['basic', 'advanced']).optional(),
  includeRawContent: z.boolean().optional(),
  includeImages: z.boolean().optional(),
  includeAnswer: z.boolean().optional(),
  language: z.string().optional(),
  region: z.string().optional(),
  timeRange: z.union([
    z.enum(['day', 'week', 'month', 'year']),
    z.object({ from: z.string().optional(), to: z.string().optional() }),
  ]).optional(),
  customParams: z.record(z.string(), z.unknown()).optional(),
  backends: z.array(z.string()).optional(),
  platform: z.union([z.string(), z.array(z.string())]).optional(),
  fusion: z.enum(['rrf', 'weighted', 'best']).optional(),
  safeSearch: z.boolean().optional(),
  includeDomains: z.array(z.string()).optional(),
  excludeDomains: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  cache: z.boolean().optional(),
  timeRangeWindow: z.object({ from: z.string().optional(), to: z.string().optional() }).optional(),
  signal: z.any().optional(),
});

export type SearchOptions = z.infer<typeof SearchOptionsSchema>;

/**
 * Search request schema
 */
export const SearchRequestSchema = z.object({
  query: z.string().min(1),
  options: SearchOptionsSchema.optional(),
  requestId: z.string().optional(),
  timestamp: z.number().optional(),
});

export type SearchRequest = z.infer<typeof SearchRequestSchema>;

/**
 * Search result schema
 */
export const SearchResultSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string().url(),
  snippet: z.string(),
  rawContent: z.string().optional(),
  score: z.number().min(0).max(1).optional(),
  source: z.string(),
  sources: z.array(z.string()).optional(),
  position: z.number().int().positive().optional(),
  publishedDate: z.string().optional(),
  author: z.string().optional(),
  images: z.array(z.string().url()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type SearchResult = z.infer<typeof SearchResultSchema>;

/**
 * Response metadata schema
 */
export const ResponseMetadataSchema = z.object({
  totalResults: z.number().int().nonnegative().optional(),
  query: z.string(),
  searchTimeMs: z.number().optional(),
  fromCache: z.boolean(),
  backendMetadata: z.record(z.string(), z.unknown()).optional(),
});

export type ResponseMetadata = z.infer<typeof ResponseMetadataSchema>;

/**
 * Search response schema
 */
export const SearchResponseSchema = z.object({
  results: z.array(SearchResultSchema),
  metadata: ResponseMetadataSchema,
  source: z.string(),
  latencyMs: z.number().int().nonnegative(),
  fromCache: z.boolean(),
  requestId: z.string().optional(),
  errors: z.array(z.string()).optional(),
});

export type SearchResponse = z.infer<typeof SearchResponseSchema>;

/**
 * Health status schema
 */
export const HealthStatusSchema = z.object({
  backendId: z.string(),
  healthy: z.boolean(),
  latencyMs: z.number().optional(),
  error: z.string().optional(),
  checkedAt: z.number(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type HealthStatus = z.infer<typeof HealthStatusSchema>;

/**
 * Backend config schema
 */
export const BackendConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  priority: z.number().int(),
  costPerRequest: z.number().nonnegative(),
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  timeoutMs: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  rateLimit: z.number().int().positive().optional(),
});

export type BackendConfig = z.infer<typeof BackendConfigSchema>;

/**
 * Circuit breaker state enum
 */
export const CircuitBreakerStateSchema = z.enum(['closed', 'open', 'half-open']);
export type CircuitBreakerState = z.infer<typeof CircuitBreakerStateSchema>;

/**
 * Circuit breaker config schema
 */
export const CircuitBreakerConfigSchema = z.object({
  failureThreshold: z.number().int().positive(),
  successThreshold: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
  minRequests: z.number().int().positive(),
});

export type CircuitBreakerConfig = z.infer<typeof CircuitBreakerConfigSchema>;

/**
 * Memory cache config schema
 */
export const MemoryCacheConfigSchema = z.object({
  enabled: z.boolean(),
  maxSize: z.number().int().positive(),
  ttlMs: z.number().int().positive(),
});

export type MemoryCacheConfig = z.infer<typeof MemoryCacheConfigSchema>;

/**
 * Redis cache config schema
 */
export const RedisCacheConfigSchema = z.object({
  enabled: z.boolean(),
  host: z.string().min(1),
  port: z.number().int().positive(),
  password: z.string().optional(),
  db: z.number().int().nonnegative().optional(),
  keyPrefix: z.string(),
  ttlMs: z.number().int().positive(),
  connectionTimeoutMs: z.number().int().positive().optional(),
  maxRetriesPerRequest: z.number().int().positive().optional(),
});

export type RedisCacheConfig = z.infer<typeof RedisCacheConfigSchema>;

/**
 * Cache config schema
 */
export const CacheConfigSchema = z.object({
  memory: MemoryCacheConfigSchema,
  redis: RedisCacheConfigSchema,
});

export type CacheConfig = z.infer<typeof CacheConfigSchema>;

/**
 * Fusion config schema
 */
export const FusionConfigSchema = z.object({
  strategy: z.enum(['rrf', 'weighted', 'best']),
  rrfK: z.number().int().positive().optional(),
  weights: z.record(z.string(), z.number()).optional(),
  maxResults: z.number().int().positive().optional(),
});

export type FusionConfig = z.infer<typeof FusionConfigSchema>;

/**
 * SimHash config schema
 */
export const SimHashConfigSchema = z.object({
  enabled: z.boolean(),
  threshold: z.number().int().nonnegative(),
  shingleSize: z.number().int().positive(),
});

export type SimHashConfig = z.infer<typeof SimHashConfigSchema>;

/**
 * Dedupe config schema
 */
export const DedupeConfigSchema = z.object({
  normalizeUrl: z.boolean(),
  simHash: SimHashConfigSchema,
  keepStrategy: z.enum(['first', 'best-score']),
});

export type DedupeConfig = z.infer<typeof DedupeConfigSchema>;

/**
 * Complete search service config schema
 */
export const SearchServiceConfigSchema = z.object({
  backends: z.array(BackendConfigSchema),
  circuitBreaker: CircuitBreakerConfigSchema,
  cache: CacheConfigSchema,
  fusion: FusionConfigSchema,
  dedupe: DedupeConfigSchema,
  defaults: SearchOptionsSchema,
  logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']),
});

export type SearchServiceConfig = z.infer<typeof SearchServiceConfigSchema>;

/**
 * Validate search service config
 */
export function validateSearchServiceConfig(config: unknown): SearchServiceConfig {
  return SearchServiceConfigSchema.parse(config);
}

/**
 * Safe validate search service config (returns result with success flag)
 */
export function safeValidateSearchServiceConfig(config: unknown):
  | { success: true; data: SearchServiceConfig }
  | { success: false; error: z.ZodError } {
  const result = SearchServiceConfigSchema.safeParse(config);
  if (result.success) {
    return { success: true, data: result.data };
  }
  return { success: false, error: result.error };
}

/**
 * Validate and load config from file
 */
export { loadConfig } from './config.js';

/**
 * Individual schema exports for testing
 */
export const Schemas = {
  SearchOptions: SearchOptionsSchema,
  SearchRequest: SearchRequestSchema,
  SearchResult: SearchResultSchema,
  ResponseMetadata: ResponseMetadataSchema,
  SearchResponse: SearchResponseSchema,
  HealthStatus: HealthStatusSchema,
  BackendConfig: BackendConfigSchema,
  CircuitBreakerState: CircuitBreakerStateSchema,
  CircuitBreakerConfig: CircuitBreakerConfigSchema,
  MemoryCacheConfig: MemoryCacheConfigSchema,
  RedisCacheConfig: RedisCacheConfigSchema,
  CacheConfig: CacheConfigSchema,
  FusionConfig: FusionConfigSchema,
  SimHashConfig: SimHashConfigSchema,
  DedupeConfig: DedupeConfigSchema,
  SearchServiceConfig: SearchServiceConfigSchema,
};

export default Schemas;
