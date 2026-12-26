/**
 * Deterministic PRNG helpers.
 *
 * `createRng(seed)` uses mulberry32: tiny, fast, and good enough for human-like
 * jitter. Same seed → same sequence, which is what makes the simulation
 * functions unit-testable (CONTRACT.md §7 requirement 2).
 */

/**
 * Create a reproducible `() => number` generator in [0, 1).
 * Without a seed the current time is used, so runs differ but stay random.
 */
/**
 * A seeded PRNG whose state can be captured and restored.
 *
 * Capturing matters for more than tests: a `Humanizer` holds one generator for
 * its whole life, so replaying a recorded interaction sequence used to be
 * impossible once the session had advanced. `snapshot()`/`restore()` make an
 * interaction trace exactly reproducible.
 */
export interface SeededRng {
  (): number;
  /** Current internal state, safe to serialise. */
  snapshot(): number;
  /** Resume from a state captured by `snapshot()`. */
  restore(state: number): void;
}

/** Create a seeded PRNG with capturable state. */
export function createRng(seed?: number): SeededRng {
  let state = normalizeSeed(seed);
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng = next as SeededRng;
  rng.snapshot = () => state;
  rng.restore = (captured: number) => {
    state = Number.isFinite(captured) ? captured >>> 0 : normalizeSeed(undefined);
  };
  return rng;
}

function normalizeSeed(seed?: number): number {
  if (seed === undefined || !Number.isFinite(seed)) {
    return (Date.now() ^ (Math.random() * 0xffffffff)) >>> 0;
  }
  // Keep full entropy but force uint32 (mulberry32 state).
  return Math.trunc(seed) >>> 0;
}

/** Uniform float in [min, max). */
export function uniform(rng: () => number, min: number, max: number): number {
  if (max <= min) return min;
  return min + (max - min) * rng();
}

/** Uniform integer in [min, max] (inclusive). */
export function uniformInt(rng: () => number, min: number, max: number): number {
  const lo = Math.ceil(Math.min(min, max));
  const hi = Math.floor(Math.max(min, max));
  if (hi <= lo) return lo;
  return lo + Math.floor(rng() * (hi - lo + 1));
}

/** Standard normal via Box–Muller (single value). */
export function gaussian(rng: () => number): number {
  let u = rng();
  // log(0) is -Infinity; resample the (measure-zero) zero case.
  while (u <= Number.EPSILON) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Log-normal sample with the given underlying mean/std of the natural log. */
export function logNormal(rng: () => number, mu: number, sigma: number): number {
  return Math.exp(mu + sigma * gaussian(rng));
}

/** Weibull sample (shape k, scale lambda). */
export function weibull(rng: () => number, shape: number, scale: number): number {
  let u = rng();
  while (u <= Number.EPSILON) u = rng();
  return scale * Math.pow(-Math.log(u), 1 / shape);
}

/** Clamp helper. */
export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Pick a stable index for a seeded generator without consuming randomness
 * twice — handy for "which candidate first" style decisions.
 */
export function pickIndex(rng: () => number, length: number): number {
  if (length <= 0) return -1;
  return Math.min(length - 1, Math.floor(rng() * length));
}
