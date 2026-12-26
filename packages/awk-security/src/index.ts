/**
 * @awk/security — public API barrel (CONTRACT.md §4).
 *
 * Dependency direction is strictly `security → core`; nothing here imports
 * another AWK package.
 */

// ---- types ----------------------------------------------------------------
export type {
  SsrfGuardConfig,
  SsrfCheckResult,
  SsrfGuard,
  SsrfGuardOptions,
  LookupFn,
  LookupAddress,
  SizeLimits,
  SizeGuard,
  CompressionEncoding,
  SanitizePolicy,
  SanitizeResult,
  InjectionSeverity,
  InjectionFinding,
  InjectionScanResult,
  UntrustedContentMeta,
  InjectionGateConfig,
  SecurityGateConfig,
  SecurityGate,
  AuditEvent,
  AuditConfig,
  AuditEventInput,
  AuditQueryFilter,
  AuditLogger,
} from './interfaces.js';

// ---- SSRF ----------------------------------------------------------------
export { createSsrfGuard, isBlockedIp, isBlockedScheme, ipInCidr, DEFAULT_SSRF_CONFIG } from './ssrf/guard.js';

// ---- size / decompression ------------------------------------------------
export {
  createSizeGuard,
  safeDecompress,
  readStreamCapped,
  encodingOf,
  normaliseSizeLimits,
  getHeader,
  baseContentType,
  DEFAULT_SIZE_LIMITS,
} from './size/guard.js';
export { StreamGuardError } from './size/guard.js';
export type { SizeGuardOptions } from './size/guard.js';

// ---- HTML sanitizer ------------------------------------------------------
export { sanitizeHtml, urlSchemeOf, DEFAULT_SANITIZE_POLICY } from './sanitizer/html.js';

// ---- prompt injection ----------------------------------------------------
export {
  scanPromptInjection,
  wrapUntrustedContent,
  severityOf,
  severityRank,
} from './injection/detector.js';

// ---- audit ---------------------------------------------------------------
export { createAuditLogger, deriveTraceId, DEFAULT_AUDIT_CONFIG } from './audit/logger.js';

// ---- unified gate --------------------------------------------------------
export { createSecurityGate, riskOf } from './gate.js';
export type { SecurityGateInternal } from './gate.js';

// ---- sandbox rendering ---------------------------------------------------
export type {
  IsolationLevel,
  SandboxConfig,
  SandboxResourceLimits,
  SandboxLaunchPlan,
  SandboxCapabilities,
  SandboxSession,
  ISandboxRenderer,
} from './sandbox/types.js';
export { detectCapabilities, platformNote } from './sandbox/capabilities.js';
export {
  buildLaunchPlan,
  normaliseSandboxConfig,
  planSandbox,
  DEFAULT_SANDBOX_CONFIG,
  DEFAULT_SANDBOX_LIMITS,
  SANDBOX_PROXY_PLACEHOLDER,
} from './sandbox/launch-plan.js';
export type { SandboxConfigInput } from './sandbox/launch-plan.js';
export {
  buildSandboxInitScripts,
  buildWebrtcBlockScript,
  buildMdnsBlockScript,
  buildBeaconGuardScript,
  buildNavigationGuardScript,
  SANDBOX_SCRIPT_MARKER,
} from './sandbox/init-scripts.js';
export {
  createSandboxRenderer,
  isPlaywrightAvailable,
  isRequestAllowed,
  contentLengthOf,
  OutputBudget,
} from './sandbox/renderer.js';
export type {
  SandboxRendererDeps,
  SandboxRendererInternal,
  SandboxSessionInternal,
} from './sandbox/renderer.js';
