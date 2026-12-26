/**
 * @awk/security — unified security gate (CONTRACT.md §4).
 *
 * Orchestrates the four independent guards so callers (`@awk/extract`,
 * `@awk/anticrawl`, `@awk/script`, `@awk/facade`) have a single entry point:
 *
 *   request  → checkRequest()  : SSRF (scheme → host → every resolved IP)
 *   response → checkResponse() : status + Content-Length + Content-Type
 *   body     → wrapBody()      : streaming byte budget
 *   text     → processText()   : injection scan → neutralise → wrap as data
 *
 * Every decision is written to the audit log, with secrets redacted.
 */

import { err, ok, toAwkError, type AwkError, type AwkResult } from '@awk/core';
import type { Readable } from 'node:stream';
import { createAuditLogger } from './audit/logger.js';
import { scanPromptInjection, severityRank, wrapUntrustedContent } from './injection/detector.js';
import { createSizeGuard, DEFAULT_SIZE_LIMITS } from './size/guard.js';
import { createSsrfGuard } from './ssrf/guard.js';
import type {
  AuditLogger,
  InjectionGateConfig,
  InjectionScanResult,
  SecurityGate,
  SecurityGateConfig,
} from './interfaces.js';

const DEFAULT_INJECTION_GATE: InjectionGateConfig = {
  blockSeverity: 'high',
  sanitize: true,
};

/** HTTP statuses that are treated as transport failures worth auditing. */
const FAILURE_STATUS_MIN = 400;

export interface SecurityGateInternal extends SecurityGate {
  readonly audit: AuditLogger;
}

export function createSecurityGate(config?: SecurityGateConfig): SecurityGateInternal {
  const ssrfConfig = config?.ssrf ?? {};
  const sizeConfig = config?.size ?? {};
  const injectionConfig: InjectionGateConfig = { ...DEFAULT_INJECTION_GATE, ...(config?.injection ?? {}) };

  const audit = createAuditLogger(config?.audit);
  const ssrf = createSsrfGuard(ssrfConfig);

  const size = createSizeGuard({
    ...DEFAULT_SIZE_LIMITS,
    ...sizeConfig,
    onViolation: (error: AwkError) => {
      audit.log({
        action: 'response.size',
        result: 'blocked',
        errorCode: error.code,
        riskScore: 70,
        meta: { message: error.message, details: error.details },
      });
    },
  });

  function auditError(action: string, error: AwkError, resource?: string): void {
    audit.log({
      action,
      result: 'blocked',
      errorCode: error.code,
      riskScore: riskOf(error.code),
      ...(resource !== undefined ? { resource } : {}),
      meta: { message: error.message, details: error.details },
    });
  }

  return {
    ssrf,
    size,
    audit,

    async checkRequest(url: string, signal?: AbortSignal): Promise<AwkResult<{ url: string; resolvedIps: string[] }>> {
      const checked = await ssrf.check(url, signal);
      if (!checked.ok) {
        auditError('request.ssrf', checked.error, url);
        return checked as AwkResult<{ url: string; resolvedIps: string[] }>;
      }
      audit.log({
        action: 'request.ssrf',
        result: 'success',
        resource: url,
        meta: { resolvedIps: checked.value.resolvedIps },
      });
      return ok({ url, resolvedIps: checked.value.resolvedIps });
    },

    checkResponse(url: string, headers: Record<string, string>, status: number): AwkResult<void> {
      try {
        if (!Number.isInteger(status) || status < 100 || status > 599) {
          const e = toAwkError(new Error(`Invalid HTTP status ${String(status)}`), 'INVALID_ARGUMENT');
          auditError('response.status', e, url);
          return err(e.code, e.message, { details: { status } });
        }

        const headerCheck = size.checkHeaders(headers);
        if (!headerCheck.ok) {
          // The size guard already audited the violation via `onViolation`.
          return headerCheck;
        }

        if (status >= FAILURE_STATUS_MIN) {
          audit.log({
            action: 'response.status',
            result: 'failure',
            resource: url,
            riskScore: status >= 500 ? 30 : 20,
            meta: { status },
          });
        } else {
          audit.log({ action: 'response.status', result: 'success', resource: url, meta: { status } });
        }
        return ok(undefined);
      } catch (e) {
        const awkErr = toAwkError(e, 'INTERNAL_ERROR');
        auditError('response.status', awkErr, url);
        return err(awkErr.code, awkErr.message, { details: awkErr.details, cause: awkErr.cause });
      }
    },

    wrapBody(stream: Readable, headers: Record<string, string>): Readable {
      return size.wrapStream(stream, headers);
    },

    processText(text: string, meta?: { url?: string }): { text: string; injection?: InjectionScanResult } {
      if (typeof text !== 'string' || text === '') {
        return { text: typeof text === 'string' ? text : '' };
      }

      const scan = scanPromptInjection(text);
      const blocked = severityRank(scan.severity) >= severityRank(injectionConfig.blockSeverity);

      if (scan.severity !== 'none') {
        audit.log({
          action: 'content.injection',
          result: blocked ? 'blocked' : 'success',
          riskScore: Math.round(scan.score * 100),
          ...(meta?.url !== undefined ? { resource: meta.url } : {}),
          ...(blocked ? { errorCode: 'PROMPT_INJECTION_DETECTED' as const } : {}),
          meta: {
            severity: scan.severity,
            score: scan.score,
            rules: [...new Set(scan.findings.map((f) => f.rule))],
          },
        });
      }

      const body = injectionConfig.sanitize ? scan.sanitizedText : text;
      // `wrapUntrustedContent` re-scans; when the gate already neutralised (or
      // deliberately did not), tell it not to apply a second policy. Reuse the
      // scan only while the fenced body is still the exact text that was scanned
      // (`body === text`); a sanitised body is re-scanned so the fence header
      // keeps reporting its own severity/score.
      const wrapped = wrapUntrustedContent(
        body,
        meta ? { url: meta.url } : undefined,
        body === text ? { neutralise: false, scan } : { neutralise: false },
      );
      return { text: wrapped, injection: scan };
    },
  };
}

/** Map an error code to a coarse 0-100 risk score for audit correlation. */
export function riskOf(code: string): number {
  switch (code) {
    case 'SSRF_BLOCKED':
    case 'PROMPT_INJECTION_DETECTED':
      return 95;
    case 'DECOMPRESSION_BOMB':
      return 90;
    case 'REDIRECT_BLOCKED':
    case 'DOMAIN_BLOCKED':
      return 85;
    case 'SCHEME_BLOCKED':
      return 80;
    case 'SIZE_LIMIT_EXCEEDED':
    case 'CONTENT_TYPE_BLOCKED':
      return 70;
    case 'SANITIZATION_FAILED':
      return 60;
    case 'DNS_ERROR':
      return 40;
    default:
      return 30;
  }
}
