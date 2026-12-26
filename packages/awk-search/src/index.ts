/**
 * Main entry point for awk-search package
 */

export * from './types.js';
export * from './config.js';
export * from './backends/index.js';
export * from './fusion/rrf.js';
export * from './dedupe/index.js';
export * from './circuit-breaker/index.js';
export * from './cache/index.js';
export * from './search-service.js';

// Re-export key classes
export {
  SearchService,
  createSearchService,
  createDefaultConfig,
} from './search-service.js';

export {
  createBackend,
  registerBackendFactory,
  getAvailableBackendTypes,
} from './backends/index.js';

export {
  createFusionStrategy,
} from './fusion/rrf.js';

export {
  createDedupeStrategy,
  UrlNormalizer,
  SimHashDeduplicator,
} from './dedupe/index.js';

export {
  CircuitBreaker,
  CircuitBreakerManager,
} from './circuit-breaker/index.js';

export {
  createCache,
  MemoryCache,
  RedisCache,
  MultiLevelCache,
} from './cache/index.js';

export {
  loadConfig,
  createDefaultConfigFile,
} from './config.js';
