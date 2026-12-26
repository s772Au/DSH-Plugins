/**
 * @awk/security — public types (CONTRACT.md §4).
 *
 * Nothing here has runtime behaviour; all logic lives in the sibling modules.
 * The signatures are frozen: consumers (extract / anticrawl / script / facade)
 * compile against this file.
 */

import type { AwkErrorCode } from '@awk/core';

// ---------------------------------------------------------------------------
// SSRF
// ---------------------------------------------------------------------------

export interface SsrfGuardConfig {
  /** Allowed URL schemes, with trailing colon. Default `['http:','https:']`. */
  allowedSchemes: string[];
  /** Allow RFC1918 / CGNAT / ULA targets. Default `false`. */
  allowPrivateIps: boolean;
  /** Allow loopback targets (127.0.0.0/8, ::1). Default `false`. */
  allowLoopback: boolean;
  /** Maximum redirect hops. Default `5`. */
  maxRedirects: number;
  /**
   * Trust the exit to resolve DNS, and skip the local answer entirely.
   *
   * A proxy resolves hostnames itself, so the local lookup is not the address the
   * connection will use. When the local resolver is a split-DNS or fake-ip
   * service (FlClash and mihomo in `enhanced-mode: fake-ip` answer with a stub in
   * a reserved range), pre-resolving and denying on that stub is a false positive
   * by construction: `2001::/32` Teredo stubs blocked Hacker News and Wikipedia
   * even though neither is anywhere near that range.
   *
   * Setting this keeps every check that does not depend on DNS — literal IPs in
   * the URL, scheme, domain lists, redirects — and leaves resolution policy to
   * the exit the caller deliberately chose.
   */
  trustProxyResolver?: boolean;
  /** Extra allowed CIDRs — evaluated before every deny rule. */
  allowCidrs?: string[];
  /** Extra blocked CIDRs — evaluated before every allow rule. */
  denyCidrs?: string[];
  /** Domain allowlist (empty = unrestricted). Supports `*.example.com`. */
  domainAllowlist?: string[];
  /** Domain blocklist. Supports `*.example.com`. */
  domainBlocklist?: string[];
  /** DNS cache TTL. `0` = never cache (defeats DNS rebinding). Default `0`. */
  dnsCacheTtlMs: number;
}

export interface SsrfCheckResult {
  allowed: boolean;
  /** Every IP the hostname resolved to (all of them are validated). */
  resolvedIps: string[];
  reason?: string;
}

export interface SsrfGuard {
  /** Validate URL: scheme, host, then every resolved IP. */
  check(url: string, signal?: AbortSignal): Promise<import('@awk/core').AwkResult<SsrfCheckResult>>;
  /** Validate the next hop of a redirect chain. */
  checkRedirect(fromUrl: string, toUrl: string, hop: number): Promise<import('@awk/core').AwkResult<SsrfCheckResult>>;
}

/** One DNS answer record. */
export interface LookupAddress {
  address: string;
  family: number;
}

/**
 * Injectable DNS resolver. Defaults to `node:dns/promises` `lookup(host,{all:true})`.
 * Tests inject a mock to simulate DNS rebinding without touching the network.
 */
export type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

export interface SsrfGuardOptions extends Partial<SsrfGuardConfig> {
  /** Override DNS resolution (tests / custom resolvers). */
  lookup?: LookupFn;
}

// ---------------------------------------------------------------------------
// Size / decompression bombs
// ---------------------------------------------------------------------------

export interface SizeLimits {
  /** Max compressed/on-the-wire body bytes. Default 10 MiB. */
  maxBytes: number;
  /** Max bytes after decompression. Default 100 MiB. */
  maxDecompressedBytes: number;
  /** Max output/input ratio for decompression. Default 100. */
  maxCompressionRatio: number;
  /** Extra cap applied on top of `maxBytes` when `Content-Length` is present. */
  maxContentLength?: number;
  /** If non-empty, only these content types are accepted. */
  allowedContentTypes?: string[];
  /** Rejected content types (executables by default). */
  blockedContentTypes?: string[];
}

export interface SizeGuard {
  /** Inspect `Content-Length` / `Content-Type`. */
  checkHeaders(headers: Record<string, string>): import('@awk/core').AwkResult<void>;
  /** Wrap a stream; abort as soon as the byte budget is exceeded. */
  wrapStream(stream: import('node:stream').Readable, headers: Record<string, string>): import('node:stream').Readable;
}

export type CompressionEncoding = 'gzip' | 'deflate' | 'br';

// ---------------------------------------------------------------------------
// HTML sanitization
// ---------------------------------------------------------------------------

export interface SanitizePolicy {
  allowedTags: string[];
  /** Tag name (or `'*'` for global) → allowed attribute names. `foo-*` = prefix. */
  allowedAttributes: Record<string, string[]>;
  /** Allowed URL schemes (no colon). Default `['http','https','mailto']`. */
  allowedSchemes: string[];
  /** Remove `<script>` (and friends). Default `true`. */
  stripScripts: boolean;
  /** Remove `<style>`. Default `true`. */
  stripStyles: boolean;
  /** Remove HTML comments. Default `true`. */
  stripComments: boolean;
  /** Hard cap on output length; excess is truncated. */
  maxLength?: number;
}

export interface SanitizeResult {
  html: string;
  removedTags: string[];
  removedAttributes: string[];
  modified: boolean;
}

// ---------------------------------------------------------------------------
// Prompt-injection detection
// ---------------------------------------------------------------------------

export type InjectionSeverity = 'none' | 'low' | 'medium' | 'high';

export interface InjectionFinding {
  rule: string;
  severity: InjectionSeverity;
  /** Matched excerpt from the original text. */
  excerpt: string;
  offset: number;
}

export interface InjectionScanResult {
  severity: InjectionSeverity;
  /** 0-1 aggregate risk score. */
  score: number;
  findings: InjectionFinding[];
  /** Text with dangerous directives neutralised / stripped. */
  sanitizedText: string;
}

export interface UntrustedContentMeta {
  url?: string;
  source?: string;
}

// ---------------------------------------------------------------------------
// Unified security gate
// ---------------------------------------------------------------------------

export interface InjectionGateConfig {
  /** Severity at or above which the gate records a `blocked` audit event. */
  blockSeverity: InjectionSeverity;
  /** Neutralise findings before wrapping. */
  sanitize: boolean;
}

export interface SecurityGateConfig {
  ssrf?: SsrfGuardOptions;
  size?: Partial<SizeLimits>;
  injection?: InjectionGateConfig;
  audit?: Partial<AuditConfig>;
}

export interface SecurityGate {
  /** Full request check: URL → SSRF (scheme/host/DNS/all IPs). */
  checkRequest(
    url: string,
    signal?: AbortSignal,
  ): Promise<import('@awk/core').AwkResult<{ url: string; resolvedIps: string[] }>>;
  /** Full response check: size limits + content type. */
  checkResponse(url: string, headers: Record<string, string>, status: number): import('@awk/core').AwkResult<void>;
  /** Byte-counting stream wrapper. */
  wrapBody(stream: import('node:stream').Readable, headers: Record<string, string>): import('node:stream').Readable;
  /** Scan + neutralise + wrap untrusted text as a data block. */
  processText(text: string, meta?: { url?: string }): { text: string; injection?: InjectionScanResult };
  readonly ssrf: SsrfGuard;
  readonly size: SizeGuard;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditEvent {
  traceId: string;
  at: number;
  action: string;
  actor?: string;
  resource?: string;
  result: 'success' | 'failure' | 'blocked';
  errorCode?: AwkErrorCode;
  /** 0-100 */
  riskScore?: number;
  meta?: Record<string, unknown>;
}

export interface AuditConfig {
  enabled: boolean;
  /** JSONL output file; empty = memory only. */
  file?: string;
  /** Ring buffer capacity. Default 10000. */
  maxMemoryEvents: number;
  /** Redact secrets before storing. Default `true`. */
  redact: boolean;
}

export type AuditEventInput = Omit<AuditEvent, 'traceId' | 'at'> & { traceId?: string; at?: number };

export interface AuditQueryFilter {
  action?: string;
  result?: string;
  since?: number;
  limit?: number;
}

export interface AuditLogger {
  log(e: AuditEventInput): void;
  query(filter?: AuditQueryFilter): AuditEvent[];
  flush(): Promise<void>;
}
