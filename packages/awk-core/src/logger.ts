/**
 * @awk/core — logger with secret redaction.
 * All AWK packages must use this instead of console.* for business logging.
 */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  silent: 100,
};

export interface LogRecord {
  level: LogLevel;
  time: number;
  name: string;
  msg: string;
  meta?: Record<string, unknown>;
}

export type LogSink = (record: LogRecord) => void;

export interface Logger {
  trace(msg: string, meta?: Record<string, unknown>): void;
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
  readonly level: LogLevel;
}

/** Keys whose values must never be logged verbatim. */
const SECRET_KEY_RE =
  /(api[-_]?key|apikey|auth|authorization|bearer|cookie|credential|passwd|password|secret|session[-_]?id|token|private[-_]?key)/i;

/** Values that look like secrets even under an innocuous key. */
const SECRET_VALUE_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,                 // OpenAI-style
  /\btvly-[A-Za-z0-9_-]{16,}\b/g,               // Tavily
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,      // Bearer tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /(https?:\/\/)[^:@/\s]+:[^@/\s]+@/gi,         // credentials in URL
];

export function redactString(s: string): string {
  let out = s;
  for (const re of SECRET_VALUE_RES) out = out.replace(re, (m, p1?: string) => (p1 ? `${p1}***:***@` : '***'));
  return out;
}

/** Recursively redact secret-looking keys/values. Depth-limited, cycle-safe. */
export function redactSecrets(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 8) return '[depth-limit]';
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1, seen));

  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) {
      out[String(k)] = SECRET_KEY_RE.test(String(k)) ? '***' : redactSecrets(v, depth + 1, seen);
    }
    return out;
  }
  if (value instanceof Set) return [...value].map((v) => redactSecrets(v, depth + 1, seen));
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message), stack: value.stack ? redactString(value.stack) : undefined };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? '***' : redactSecrets(v, depth + 1, seen);
  }
  return out;
}

const defaultSink: LogSink = (rec) => {
  const stream = rec.level === 'error' || rec.level === 'warn' ? process.stderr : process.stdout;
  const line = JSON.stringify({ ...rec, msg: redactString(rec.msg), meta: redactSecrets(rec.meta) });
  stream.write(`${line}\n`);
};

function makeLogger(
  name: string,
  level: LogLevel,
  bindings: Record<string, unknown>,
  sink: LogSink,
): Logger {
  const emit = (lvl: LogLevel, msg: string, meta?: Record<string, unknown>) => {
    if (LEVEL_ORDER[lvl] < LEVEL_ORDER[level]) return;
    sink({ level: lvl, time: Date.now(), name, msg, meta: { ...bindings, ...meta } });
  };
  return {
    level,
    trace: (m, meta) => emit('trace', m, meta),
    debug: (m, meta) => emit('debug', m, meta),
    info: (m, meta) => emit('info', m, meta),
    warn: (m, meta) => emit('warn', m, meta),
    error: (m, meta) => emit('error', m, meta),
    child: (extra) => makeLogger(name, level, { ...bindings, ...extra }, sink),
  };
}

export interface CreateLoggerOptions {
  level?: LogLevel;
  name?: string;
  sink?: LogSink;
  bindings?: Record<string, unknown>;
}

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? (process.env['AWK_LOG_LEVEL'] as LogLevel | undefined) ?? 'info';
  return makeLogger(opts.name ?? 'awk', level, opts.bindings ?? {}, opts.sink ?? defaultSink);
}

/** Logger that discards everything — handy in tests. */
export function createNullLogger(): Logger {
  return makeLogger('awk', 'silent', {}, () => {});
}

/** In-memory logger for assertions in tests. */
export function createMemoryLogger(level: LogLevel = 'trace'): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const logger = makeLogger('awk-test', level, {}, (r) => records.push(r));
  return { logger, records };
}
