/**
 * @awk/core — public API.
 * Every AWK package imports from here; nothing imports from the packages.
 */

export type {
  AwkErrorCode,
  AwkError,
  AwkResult,
} from './errors.js';
export {
  ok,
  err,
  toAwkError,
  isAwkError,
  unwrapError,
} from './errors.js';

export type {
  LogRecord,
  LogSink,
  Logger,
  LogLevel,
  CreateLoggerOptions,
} from './logger.js';
export {
  createLogger,
  createNullLogger,
  createMemoryLogger,
  redactString,
  redactSecrets,
} from './logger.js';

export type { ConfigSource } from './config.js';
export {
  interpolateEnv,
  interpolateEnvString,
  deepMerge,
  parseYaml,
  loadConfig,
  resolveRelative,
  discoverConfigFile,
  parseSetOverrides,
} from './config.js';

export type { RetryPolicy, SimHashOptions } from './utils.js';
export {
  sleep,
  withTimeout,
  retry,
  DEFAULT_RETRY_POLICY,
  hashContent,
  hashBuffer,
  simhash64,
  hammingDistance64,
  normalizeUrl,
  hostOf,
  truncate,
  collapseWhitespace,
  chunk,
  uniqueBy,
  parseJson,
  domainMatches,
} from './utils.js';

export type { IpVersion, ParsedIp, IpClassification } from './ip.js';
export {
  parseIpv4,
  parseIpv6,
  parseIp,
  ipInCidr,
  classifyIp,
  extractEmbeddedIpv4,
  BLOCKED_V4_CIDRS,
  BLOCKED_V6_CIDRS,
  LOOPBACK_V4_CIDRS,
  LOOPBACK_V6_CIDRS,
} from './ip.js';

/* ------------------------------------------------------------------ *
 * Proxy-aware fetch (src/proxy-fetch.ts)
 * ------------------------------------------------------------------ */

export type { ProxyEndpoint, ProxyResponse } from './proxy-fetch.js';
export { createProxyFetch, parseProxyEndpoint } from './proxy-fetch.js';
