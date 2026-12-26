/**
 * @awk/core — configuration loading: YAML + env interpolation + zod validation.
 */

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import yaml from 'js-yaml';
import type { ZodType } from 'zod';
import { err, ok, toAwkError, type AwkResult } from './errors.js';

export interface ConfigSource {
  /** YAML file path */
  file?: string;
  /** Environment (defaults to process.env) */
  env?: NodeJS.ProcessEnv;
  /** Highest-precedence overrides */
  overrides?: Record<string, unknown>;
  /** Base directory for resolving relative paths in the config file */
  baseDir?: string;
}

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Replace `${VAR}` / `${VAR:-default}` inside strings. Missing with no default → ''. */
export function interpolateEnvString(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(ENV_PATTERN, (_m, name: string, fallback?: string) => {
    const v = env[name];
    if (v !== undefined && v !== '') return v;
    return fallback ?? '';
  });
}

/** Deep-walk a config object, interpolating env vars in every string leaf. */
export function interpolateEnv(value: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  if (typeof value === 'string') return interpolateEnvString(value, env);
  if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateEnv(v, env);
    }
    return out;
  }
  return value;
}

/** Shallow-ish deep merge: plain objects merge, arrays/scalars replace. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined || override === null) return base;
  if (Array.isArray(override)) return override as unknown as T;
  if (typeof override !== 'object') return override as unknown as T;
  if (typeof base !== 'object' || base === null || Array.isArray(base)) {
    return override as unknown as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    out[k] = k in out ? deepMerge((base as Record<string, unknown>)[k], v) : v;
  }
  return out as unknown as T;
}

export function parseYaml(text: string): AwkResult<Record<string, unknown>> {
  try {
    const parsed = yaml.load(text);
    if (parsed === null || parsed === undefined) return ok({});
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      return err('INVALID_ARGUMENT', 'Config root must be a mapping');
    }
    return ok(parsed as Record<string, unknown>);
  } catch (e) {
    return err('INVALID_ARGUMENT', `YAML parse error: ${toAwkError(e).message}`, { cause: e });
  }
}

/**
 * Load config: defaults (from schema) ← file ← env ← overrides, then validate.
 * Returns INVALID_ARGUMENT with readable issue list when validation fails.
 */
export function loadConfig<T>(
  schema: ZodType<T>,
  source: ConfigSource = {},
): AwkResult<T> {
  let merged: unknown;

  // Start from schema defaults
  const parsed = schema.safeParse({});
  if (parsed.success) {
    merged = parsed.data;
  } else {
    merged = {};
  }

  if (source.file) {
    try {
      const abs = isAbsolute(source.file) ? source.file : resolve(process.cwd(), source.file);
      const text = readFileSync(abs, 'utf8');
      const y = parseYaml(text);
      if (!y.ok) return y;
      const withEnv = interpolateEnv(y.value, source.env ?? process.env) as Record<string, unknown>;
      merged = deepMerge(merged, withEnv);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return err('INVALID_ARGUMENT', `Config file not found: ${source.file}`, { cause: e });
      }
      return err('INVALID_ARGUMENT', `Cannot read config file: ${toAwkError(e).message}`, { cause: e });
    }
  }

  if (source.overrides) merged = deepMerge(merged, source.overrides);

  const result = schema.safeParse(merged);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    return err('INVALID_ARGUMENT', `Config validation failed: ${issues}`, {
      details: { issues: result.error.issues },
    });
  }
  return ok(result.data);
}

/** Resolve a possibly-relative path against a config file's directory. */
export function resolveRelative(configFile: string | undefined, p: string): string {
  if (isAbsolute(p)) return p;
  const base = configFile ? dirname(resolve(configFile)) : process.cwd();
  return resolve(base, p);
}

/** Discover a config file via AWK_CONFIG env var or well-known names. */
export function discoverConfigFile(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | undefined {
  const explicit = env['AWK_CONFIG'];
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(cwd, explicit);
  for (const name of ['awk.config.yaml', 'awk.config.yml', 'awk.yaml']) {
    const candidate = resolve(cwd, name);
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

/** Turn a flat list of KEY=VALUE strings into an overrides object (CLI --set support). */
export function parseSetOverrides(pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const path = pair.slice(0, eq).split('.');
    const raw = pair.slice(eq + 1);
    let value: unknown = raw;
    if (raw === 'true') value = true;
    else if (raw === 'false') value = false;
    else if (raw === 'null') value = null;
    else if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);

    let cursor = out;
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i] as string;
      if (typeof cursor[key] !== 'object' || cursor[key] === null) cursor[key] = {};
      cursor = cursor[key] as Record<string, unknown>;
    }
    cursor[path[path.length - 1] as string] = value;
  }
  return out;
}
