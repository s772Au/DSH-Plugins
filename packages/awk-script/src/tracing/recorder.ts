/**
 * Trace recorder — an in-memory ring buffer of everything the agent did and
 * observed. Used for post-hoc debugging ("four-layer traceability") and by the
 * facade to hand a transcript back to the model.
 */

import type { ITraceRecorder, TraceEntry } from '../types.js';

export interface TraceRecorderOptions {
  /** Ring-buffer capacity; oldest entries are dropped. Default 1000. */
  maxEntries?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

export interface TraceRecorder extends ITraceRecorder {
  readonly size: number;
  readonly capacity: number;
}

const DEFAULT_MAX_ENTRIES = 1_000;

export function createTraceRecorder(opts: TraceRecorderOptions = {}): TraceRecorder {
  const capacity = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const now = opts.now ?? Date.now;
  let buffer: TraceEntry[] = [];

  const record: ITraceRecorder['record'] = (entry) => {
    const full: TraceEntry = {
      at: entry.at ?? now(),
      kind: entry.kind,
      name: entry.name,
      ...(entry.data !== undefined ? { data: entry.data } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    };
    buffer.push(full);
    if (buffer.length > capacity) {
      buffer = buffer.slice(buffer.length - capacity);
    }
  };

  const entries = (): TraceEntry[] => buffer.map((e) => ({ ...e }));

  const exportAs = (format: 'json' | 'text' = 'json'): string => {
    if (format === 'text') return exportText(buffer);
    return JSON.stringify(sanitize(buffer), null, 2) ?? '[]';
  };

  const clear = (): void => {
    buffer = [];
  };

  return {
    record,
    entries,
    export: exportAs,
    clear,
    get size() {
      return buffer.length;
    },
    get capacity() {
      return capacity;
    },
  };
}

/** One line per entry: `+1234ms action click {"selector":"#go"}`. */
function exportText(entries: TraceEntry[]): string {
  return entries
    .map((e) => {
      const duration = e.durationMs !== undefined ? ` (${Math.round(e.durationMs)}ms)` : '';
      const data = e.data === undefined ? '' : ` ${safeStringify(e.data)}`;
      return `[${e.at}] ${e.kind} ${e.name}${duration}${data}`;
    })
    .join('\n');
}

function safeStringify(value: unknown): string {
  try {
    const out = JSON.stringify(sanitize(value));
    return out ?? String(value);
  } catch {
    return '[unserializable]';
  }
}

/**
 * Deep-convert a value into JSON-safe data: BigInt → string, Error → plain
 * object, binary → placeholder, circular references → '[circular]'.
 * Traces are diagnostic output — they must never throw while being exported.
 */
export function sanitize(value: unknown, seen: WeakSet<object> = new WeakSet(), depth = 0): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'bigint') return `${(value as bigint).toString()}n`;
  if (type === 'function') return '[function]';
  if (type === 'symbol') return String(value);
  if (type !== 'object') return value;
  if (depth > 8) return '[depth-limit]';

  const obj = value as object;
  if (seen.has(obj)) return '[circular]';
  seen.add(obj);

  try {
    if (obj instanceof Error) {
      const stack = obj.stack ? obj.stack.split(/\r?\n/).slice(0, 5).join('\n') : undefined;
      return {
        name: obj.name,
        message: obj.message,
        ...(stack ? { stack } : {}),
      };
    }
    if (obj instanceof Uint8Array) {
      return `[Uint8Array ${obj.byteLength}]`;
    }
    if (Array.isArray(obj)) {
      return obj.map((item) => sanitize(item, seen, depth + 1));
    }
    if (obj instanceof Date) return obj.toISOString();

    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      out[key] = sanitize(item, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}
