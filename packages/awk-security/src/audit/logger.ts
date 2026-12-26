/**
 * @awk/security — audit logger (CONTRACT.md §4).
 *
 * Two sinks, both optional and independent:
 *   - an in-memory ring buffer (`maxMemoryEvents`), queried synchronously;
 *   - an append-only JSONL file, written through a serialised async queue.
 *
 * Secrets are redacted with `@awk/core`'s `redactSecrets` *before* an event ever
 * reaches either sink, so a token can never be persisted by accident.
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { redactSecrets } from '@awk/core';
import type { AuditConfig, AuditEvent, AuditEventInput, AuditLogger, AuditQueryFilter } from '../interfaces.js';

export const DEFAULT_AUDIT_CONFIG: AuditConfig = {
  enabled: true,
  maxMemoryEvents: 10_000,
  redact: true,
};

/** Derive a stable, non-reversible trace id from the action + time. */
function newTraceId(): string {
  return randomUUID();
}

/** Cheap deterministic id used when `meta.traceId` is absent. */
export function deriveTraceId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

export function createAuditLogger(config?: Partial<AuditConfig>): AuditLogger {
  const cfg: AuditConfig = { ...DEFAULT_AUDIT_CONFIG, ...(config ?? {}) };
  const capacity = Number.isFinite(cfg.maxMemoryEvents) && cfg.maxMemoryEvents > 0 ? Math.floor(cfg.maxMemoryEvents) : 0;

  // Ring buffer: `events` never exceeds `capacity`.
  const events: AuditEvent[] = [];

  const file = cfg.file && cfg.file.trim() !== '' ? cfg.file : undefined;
  let writeChain: Promise<void> = Promise.resolve();
  let dirReady: Promise<void> | null = null;

  function ensureDir(): Promise<void> {
    if (!file) return Promise.resolve();
    if (!dirReady) {
      dirReady = mkdir(dirname(file), { recursive: true }).then(
        () => undefined,
        (e: unknown) => {
          dirReady = null;
          throw e;
        },
      );
    }
    return dirReady;
  }

  function serialise(e: AuditEvent): string {
    try {
      return JSON.stringify(e);
    } catch {
      // Circular meta, BigInt, ... — degrade rather than lose the event.
      return JSON.stringify({
        traceId: e.traceId,
        at: e.at,
        action: e.action,
        result: e.result,
        errorCode: e.errorCode,
        riskScore: e.riskScore,
        meta: { unserialisable: true },
      });
    }
  }

  function appendLine(event: AuditEvent): void {
    if (!file) return;
    // Serialise only when the file sink will consume the line; the default
    // memory-only logger used to stringify every event and discard the result.
    const line = serialise(event);
    writeChain = writeChain.then(async () => {
      try {
        await ensureDir();
        await appendFile(file, `${line}\n`, 'utf8');
      } catch {
        // Audit must never break the request path.
      }
    });
  }

  return {
    log(input: AuditEventInput): void {
      if (!cfg.enabled) return;
      try {
        const at = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now();
        const traceId = input.traceId && input.traceId.trim() !== '' ? input.traceId : newTraceId();

        const raw: AuditEvent = {
          traceId,
          at,
          action: input.action,
          result: input.result,
          ...(input.actor !== undefined ? { actor: input.actor } : {}),
          ...(input.resource !== undefined ? { resource: input.resource } : {}),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
          ...(input.riskScore !== undefined ? { riskScore: input.riskScore } : {}),
          ...(input.meta !== undefined ? { meta: input.meta } : {}),
        };

        const event = cfg.redact ? (redactSecrets(raw) as AuditEvent) : raw;

        if (capacity > 0) {
          // Ring buffer: oldest event is evicted once full.
          if (events.length >= capacity) events.shift();
          events.push(event);
        }

        appendLine(event);
      } catch {
        // Never throw out of the audit logger.
      }
    },

    query(filter?: AuditQueryFilter): AuditEvent[] {
      let out = events;
      if (filter) {
        const { action, result, since, limit } = filter;
        if (action !== undefined) out = out.filter((e) => e.action === action);
        if (result !== undefined) out = out.filter((e) => e.result === result);
        if (since !== undefined) out = out.filter((e) => e.at >= since);
        if (limit !== undefined && limit >= 0) {
          // Most recent `limit` events, returned in chronological order.
          out = out.slice(Math.max(0, out.length - Math.floor(limit)));
        }
      }
      // Copy so callers cannot mutate the buffer.
      return out.map((e) => ({ ...e }));
    },

    async flush(): Promise<void> {
      // Contract §1.3: never throw across the public boundary. Write failures are
      // swallowed here on purpose — auditing must not become a new failure mode
      // for the caller.
      try {
        await writeChain;
      } catch {
        // ignore
      }
    },
  };
}
