/**
 * Configuration loader for awk-search
 * Supports YAML file + environment variable overrides
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  SearchServiceConfig,
  BackendConfig,
  CacheConfig,
  CircuitBreakerConfig,
  FusionConfig,
  DedupeConfig,
  SearchOptions,
} from './types.js';

/** Default Redis cache settings, reused when a config omits the section. */
function defaultRedisCacheConfig() {
  return {
    enabled: false,
    host: 'localhost',
    port: 6379,
    keyPrefix: 'awk:search:',
    ttlMs: 3600000, // 1 hour
    connectionTimeoutMs: 5000,
    maxRetriesPerRequest: 3,
  };
}

/**
 * Default configuration
 */
const DEFAULT_CONFIG: SearchServiceConfig = {
  backends: [],
  circuitBreaker: {
    failureThreshold: 5,
    successThreshold: 2,
    timeoutMs: 30000,
    minRequests: 10,
  },
  cache: {
    memory: {
      enabled: true,
      maxSize: 1000,
      ttlMs: 300000, // 5 minutes
    },
    redis: defaultRedisCacheConfig(),
  },
  fusion: {
    strategy: 'rrf',
    rrfK: 60,
    maxResults: 20,
  },
  dedupe: {
    normalizeUrl: true,
    simHash: {
      enabled: false,
      threshold: 10,
      shingleSize: 3,
    },
    keepStrategy: 'best-score',
  },
  defaults: {
    maxResults: 10,
    depth: 'basic',
    includeRawContent: false,
    includeImages: false,
    includeAnswer: false,
    language: 'en',
    region: 'us',
  },
  logLevel: 'info',
};

/**
 * Load configuration from YAML file with environment variable overrides
 */
export function loadConfig(configPath?: string): SearchServiceConfig {
  let config = { ...DEFAULT_CONFIG };

  // Load from YAML file if provided
  if (configPath && fs.existsSync(configPath)) {
    const fileContent = fs.readFileSync(configPath, 'utf-8');
    const fileConfig = yaml.load(fileContent) as Partial<SearchServiceConfig>;
    config = deepMerge(config, fileConfig);
  }

  // Override with environment variables
  config = applyEnvOverrides(config);

  // Validate configuration
  validateConfig(config);

  return config;
}

/**
 * Deep merge two objects
 */
function deepMerge<T extends object>(target: T, source: Partial<T>): T {
  const result = { ...target } as Record<string, unknown>;

  for (const key of Object.keys(source) as (keyof T & string)[]) {
    const sourceValue = source[key] as unknown;
    const targetValue = target[key] as unknown;

    if (
      sourceValue !== null &&
      typeof sourceValue === 'object' &&
      !Array.isArray(sourceValue) &&
      targetValue !== null &&
      typeof targetValue === 'object' &&
      !Array.isArray(targetValue)
    ) {
      result[key] = deepMerge(
        targetValue as Record<string, unknown>,
        sourceValue as Record<string, unknown>
      );
    } else if (sourceValue !== undefined) {
      result[key] = sourceValue;
    }
  }

  return result as T;
}

/**
 * Apply environment variable overrides
 * Convention: AWK_SEARCH_<SECTION>_<KEY> (e.g., AWK_SEARCH_CACHE_REDIS_HOST)
 */
function applyEnvOverrides(config: SearchServiceConfig): SearchServiceConfig {
  const env = process.env;
  const result = { ...config };

  // Circuit breaker overrides
  if (env.AWK_SEARCH_CIRCUIT_BREAKER_FAILURE_THRESHOLD) {
    result.circuitBreaker = {
      ...result.circuitBreaker,
      failureThreshold: parseInt(env.AWK_SEARCH_CIRCUIT_BREAKER_FAILURE_THRESHOLD, 10),
    };
  }
  if (env.AWK_SEARCH_CIRCUIT_BREAKER_SUCCESS_THRESHOLD) {
    result.circuitBreaker = {
      ...result.circuitBreaker,
      successThreshold: parseInt(env.AWK_SEARCH_CIRCUIT_BREAKER_SUCCESS_THRESHOLD, 10),
    };
  }
  if (env.AWK_SEARCH_CIRCUIT_BREAKER_TIMEOUT_MS) {
    result.circuitBreaker = {
      ...result.circuitBreaker,
      timeoutMs: parseInt(env.AWK_SEARCH_CIRCUIT_BREAKER_TIMEOUT_MS, 10),
    };
  }
  if (env.AWK_SEARCH_CIRCUIT_BREAKER_MIN_REQUESTS) {
    result.circuitBreaker = {
      ...result.circuitBreaker,
      minRequests: parseInt(env.AWK_SEARCH_CIRCUIT_BREAKER_MIN_REQUESTS, 10),
    };
  }

  // Cache overrides
  if (env.AWK_SEARCH_CACHE_MEMORY_ENABLED) {
    result.cache = {
      ...result.cache,
      memory: {
        ...result.cache.memory,
        enabled: env.AWK_SEARCH_CACHE_MEMORY_ENABLED === 'true',
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_MEMORY_MAX_SIZE) {
    result.cache = {
      ...result.cache,
      memory: {
        ...result.cache.memory,
        maxSize: parseInt(env.AWK_SEARCH_CACHE_MEMORY_MAX_SIZE, 10),
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_MEMORY_TTL_MS) {
    result.cache = {
      ...result.cache,
      memory: {
        ...result.cache.memory,
        ttlMs: parseInt(env.AWK_SEARCH_CACHE_MEMORY_TTL_MS, 10),
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_ENABLED) {
    const base = result.cache.redis ?? defaultRedisCacheConfig();
    result.cache = { ...result.cache, redis: { ...base, enabled: env.AWK_SEARCH_CACHE_REDIS_ENABLED === 'true' } };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_HOST) {
    const base = result.cache.redis ?? defaultRedisCacheConfig();
    result.cache = {
      ...result.cache,
      redis: {
        ...base,
        host: env.AWK_SEARCH_CACHE_REDIS_HOST,
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_PORT) {
    result.cache = {
      ...result.cache,
      redis: {
        ...(result.cache.redis ?? defaultRedisCacheConfig()),
        port: parseInt(env.AWK_SEARCH_CACHE_REDIS_PORT, 10),
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_PASSWORD) {
    result.cache = {
      ...result.cache,
      redis: {
        ...(result.cache.redis ?? defaultRedisCacheConfig()),
        password: env.AWK_SEARCH_CACHE_REDIS_PASSWORD,
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_DB) {
    result.cache = {
      ...result.cache,
      redis: {
        ...(result.cache.redis ?? defaultRedisCacheConfig()),
        db: parseInt(env.AWK_SEARCH_CACHE_REDIS_DB, 10),
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_KEY_PREFIX) {
    result.cache = {
      ...result.cache,
      redis: {
        ...(result.cache.redis ?? defaultRedisCacheConfig()),
        keyPrefix: env.AWK_SEARCH_CACHE_REDIS_KEY_PREFIX,
      },
    };
  }
  if (env.AWK_SEARCH_CACHE_REDIS_TTL_MS) {
    result.cache = {
      ...result.cache,
      redis: {
        ...(result.cache.redis ?? defaultRedisCacheConfig()),
        ttlMs: parseInt(env.AWK_SEARCH_CACHE_REDIS_TTL_MS, 10),
      },
    };
  }

  // Fusion overrides
  if (env.AWK_SEARCH_FUSION_STRATEGY) {
    result.fusion = {
      ...result.fusion,
      strategy: env.AWK_SEARCH_FUSION_STRATEGY as FusionConfig['strategy'],
    };
  }
  if (env.AWK_SEARCH_FUSION_RRF_K) {
    result.fusion = {
      ...result.fusion,
      rrfK: parseInt(env.AWK_SEARCH_FUSION_RRF_K, 10),
    };
  }
  if (env.AWK_SEARCH_FUSION_MAX_RESULTS) {
    result.fusion = {
      ...result.fusion,
      maxResults: parseInt(env.AWK_SEARCH_FUSION_MAX_RESULTS, 10),
    };
  }

  // Dedupe overrides
  if (env.AWK_SEARCH_DEDUPE_NORMALIZE_URL) {
    result.dedupe = {
      ...result.dedupe,
      normalizeUrl: env.AWK_SEARCH_DEDUPE_NORMALIZE_URL === 'true',
    };
  }
  if (env.AWK_SEARCH_DEDUPE_SIMHASH_ENABLED) {
    result.dedupe = {
      ...result.dedupe,
      simHash: {
        ...result.dedupe.simHash,
        enabled: env.AWK_SEARCH_DEDUPE_SIMHASH_ENABLED === 'true',
      },
    };
  }
  if (env.AWK_SEARCH_DEDUPE_SIMHASH_THRESHOLD) {
    result.dedupe = {
      ...result.dedupe,
      simHash: {
        ...result.dedupe.simHash,
        threshold: parseInt(env.AWK_SEARCH_DEDUPE_SIMHASH_THRESHOLD, 10),
      },
    };
  }
  if (env.AWK_SEARCH_DEDUPE_SIMHASH_SHINGLE_SIZE) {
    result.dedupe = {
      ...result.dedupe,
      simHash: {
        ...result.dedupe.simHash,
        shingleSize: parseInt(env.AWK_SEARCH_DEDUPE_SIMHASH_SHINGLE_SIZE, 10),
      },
    };
  }
  if (env.AWK_SEARCH_DEDUPE_KEEP_STRATEGY) {
    result.dedupe = {
      ...result.dedupe,
      keepStrategy: env.AWK_SEARCH_DEDUPE_KEEP_STRATEGY as DedupeConfig['keepStrategy'],
    };
  }

  // Defaults overrides
  if (env.AWK_SEARCH_DEFAULTS_MAX_RESULTS) {
    result.defaults = {
      ...result.defaults,
      maxResults: parseInt(env.AWK_SEARCH_DEFAULTS_MAX_RESULTS, 10),
    };
  }
  if (env.AWK_SEARCH_DEFAULTS_DEPTH) {
    result.defaults = {
      ...result.defaults,
      depth: env.AWK_SEARCH_DEFAULTS_DEPTH as SearchOptions['depth'],
    };
  }
  if (env.AWK_SEARCH_DEFAULTS_LANGUAGE) {
    result.defaults = {
      ...result.defaults,
      language: env.AWK_SEARCH_DEFAULTS_LANGUAGE,
    };
  }
  if (env.AWK_SEARCH_DEFAULTS_REGION) {
    result.defaults = {
      ...result.defaults,
      region: env.AWK_SEARCH_DEFAULTS_REGION,
    };
  }

  // Log level
  if (env.AWK_SEARCH_LOG_LEVEL) {
    result.logLevel = env.AWK_SEARCH_LOG_LEVEL as SearchServiceConfig['logLevel'];
  }

  // Backend-specific env overrides (AWK_SEARCH_BACKEND_<ID>_<KEY>)
  result.backends = result.backends.map((backend) => {
    const prefix = `AWK_SEARCH_BACKEND_${backend.id.toUpperCase()}_`;
    const backendEnv: Record<string, string> = {};

    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith(prefix)) {
        backendEnv[key.slice(prefix.length)] = value ?? '';
      }
    }

    if (Object.keys(backendEnv).length === 0) {
      return backend;
    }

    const mergedBackend = { ...backend, config: { ...backend.config } };

    if (backendEnv.ENABLED) {
      mergedBackend.enabled = backendEnv.ENABLED === 'true';
    }
    if (backendEnv.PRIORITY) {
      mergedBackend.priority = parseInt(backendEnv.PRIORITY, 10);
    }
    if (backendEnv.COST_PER_REQUEST) {
      mergedBackend.costPerRequest = parseFloat(backendEnv.COST_PER_REQUEST);
    }
    if (backendEnv.TIMEOUT_MS) {
      mergedBackend.timeoutMs = parseInt(backendEnv.TIMEOUT_MS, 10);
    }
    if (backendEnv.MAX_RETRIES) {
      mergedBackend.maxRetries = parseInt(backendEnv.MAX_RETRIES, 10);
    }
    if (backendEnv.RATE_LIMIT) {
      mergedBackend.rateLimit = parseInt(backendEnv.RATE_LIMIT, 10);
    }

    // Merge config overrides
    for (const [key, value] of Object.entries(backendEnv)) {
      if (key.startsWith('CONFIG_')) {
        // Preserve the camelCase shape backend configs read (`apiKey`, `baseUrl`).
        // Lowercasing everything turned `..._APIKEY` into `apikey`, which no
        // backend ever looked at. Accept both `APIKEY` and `API_KEY` spellings.
        const raw = key.slice(7).toLowerCase();
        const aliases: Record<string, string> = { apikey: 'apiKey', baseurl: 'baseUrl', instancename: 'instanceName' };
        const configKey = aliases[raw] ?? raw.replace(/_([a-z])/g, (_m, ch: string) => ch.toUpperCase());
        (mergedBackend.config as Record<string, unknown>)[configKey] = parseEnvValue(value);
      }
    }

    return mergedBackend;
  });

  return result;
}

/**
 * Parse environment variable value to appropriate type
 */
function parseEnvValue(value: string): unknown {
  // Boolean
  if (value === 'true') return true;
  if (value === 'false') return false;
  // Number
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  if (/^\d*\.\d+$/.test(value)) return parseFloat(value);
  // JSON
  try {
    return JSON.parse(value);
  } catch {
    // String
    return value;
  }
}

/**
 * Validate configuration
 */
function validateConfig(config: SearchServiceConfig): void {
  // Backends are optional at load time: a service with none configured simply
  // has nothing to query (search() will return ALL_BACKENDS_FAILED). Requiring
  // one here would make the default config unloadable.
  if (!Array.isArray(config.backends)) {
    throw new Error('config.backends must be an array');
  }

  // Validate circuit breaker
  if (config.circuitBreaker.failureThreshold <= 0) {
    throw new Error('Circuit breaker failureThreshold must be > 0');
  }
  if (config.circuitBreaker.successThreshold <= 0) {
    throw new Error('Circuit breaker successThreshold must be > 0');
  }
  if (config.circuitBreaker.timeoutMs <= 0) {
    throw new Error('Circuit breaker timeoutMs must be > 0');
  }

  // Validate cache
  if (config.cache.memory.enabled && config.cache.memory.maxSize <= 0) {
    throw new Error('Memory cache maxSize must be > 0');
  }
  if (config.cache.memory.enabled && config.cache.memory.ttlMs <= 0) {
    throw new Error('Memory cache ttlMs must be > 0');
  }
  if (config.cache.redis?.enabled) {
    if (!config.cache.redis.host) {
      throw new Error('Redis host is required when redis cache is enabled');
    }
    if (config.cache.redis.port <= 0) {
      throw new Error('Redis port must be > 0');
    }
  }

  // Validate fusion
  if (config.fusion.strategy === 'rrf' && (!config.fusion.rrfK || config.fusion.rrfK <= 0)) {
    throw new Error('RRF k must be > 0 when using RRF strategy');
  }
  if (config.fusion.maxResults && config.fusion.maxResults <= 0) {
    throw new Error('Fusion maxResults must be > 0');
  }

  // Validate dedupe
  if (config.dedupe.simHash.enabled) {
    if (config.dedupe.simHash.threshold < 0) {
      throw new Error('SimHash threshold must be >= 0');
    }
    if (config.dedupe.simHash.shingleSize <= 0) {
      throw new Error('SimHash shingleSize must be > 0');
    }
  }
}

/**
 * Create default configuration file
 */
export function createDefaultConfigFile(outputPath: string): void {
  // Never mutate the module-level defaults: generating an example file used to
  // make every later `loadConfig()` in this process see three enabled backends.
  const config: SearchServiceConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as SearchServiceConfig;

  // Add example backends
  config.backends = [
    {
      id: 'tavily',
      name: 'Tavily',
      priority: 100,
      costPerRequest: 0.001,
      enabled: true,
      config: {
        apiKey: '${TAVILY_API_KEY}',
        baseUrl: 'https://api.tavily.com',
      },
      timeoutMs: 10000,
      maxRetries: 3,
      rateLimit: 60,
    },
    {
      id: 'searxng',
      name: 'SearXNG',
      priority: 80,
      costPerRequest: 0,
      enabled: false,
      config: {
        baseUrl: 'http://localhost:8080',
        instanceName: 'local',
      },
      timeoutMs: 15000,
      maxRetries: 2,
      rateLimit: 30,
    },
    {
      id: 'serper',
      name: 'Serper',
      priority: 60,
      costPerRequest: 0.001,
      enabled: false,
      config: {
        apiKey: '${SERPER_API_KEY}',
        baseUrl: 'https://google.serper.dev',
      },
      timeoutMs: 10000,
      maxRetries: 3,
      rateLimit: 60,
    },
  ];

  const yamlContent = yaml.dump(config, {
    indent: 2,
    lineWidth: 120,
    noRefs: true,
    sortKeys: true,
  });

  fs.writeFileSync(outputPath, yamlContent, 'utf-8');
}

export { DEFAULT_CONFIG };
