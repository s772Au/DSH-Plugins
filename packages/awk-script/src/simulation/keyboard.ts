/**
 * Keyboard timing simulation — pure functions.
 *
 * Real typing is not uniform: inter-key intervals follow a right-skewed
 * distribution (log-normal is a decent fit), and humans pause at word
 * boundaries or when thinking. We sample a log-normal, squash it into
 * `typingDelayMsRange`, and with probability `typingPauseChance` add an extra
 * long pause drawn from `typingPauseMsRange`.
 */

import { clamp, createRng, logNormal, uniform, uniformInt } from './rng.js';
import type { HumanizeConfig } from '../types.js';

/**
 * Per-character typing delays for `text`.
 *
 * - returns exactly `text.length` entries (UTF-16 code units)
 * - deterministic for a given `rng`
 * - base values lie in `typingDelayMsRange`; entries with a thinking pause can
 *   exceed it by up to `typingPauseMsRange[1]`
 */
export function humanTypingDelays(
  text: string,
  cfg: HumanizeConfig,
  rng: () => number = createRng(),
): number[] {
  const [lo, hi] = normalizeRange(cfg.typingDelayMsRange, [40, 180]);
  const [pauseLo, pauseHi] = normalizeRange(cfg.typingPauseMsRange, [300, 900]);
  const pauseChance = clamp(cfg.typingPauseChance, 0, 1);
  const chars = Array.from(text); // code points, so emoji count as one key
  const delays: number[] = [];

  for (let i = 0; i < chars.length; i++) {
    const delay = sampleKeystrokeDelay(rng, lo, hi);
    let total = delay;

    // Long "thinking" pause — never on the first key, humans start fast.
    if (i > 0 && rng() < pauseChance) {
      total += uniformInt(rng, pauseLo, pauseHi);
    }

    // Slightly longer after whitespace/newline, like a real typist.
    const ch = chars[i] ?? '';
    if (/[\s\n]/.test(ch)) {
      total += uniform(rng, 10, 60);
    }

    delays.push(Math.round(clamp(total, 0, pauseHi + hi + 60)));
  }

  return delays;
}

/**
 * Sample a single keystroke interval: log-normal shaped, then mapped into the
 * configured range so the result is always inside it.
 */
function sampleKeystrokeDelay(rng: () => number, lo: number, hi: number): number {
  if (hi <= lo) return lo;
  const sample = logNormal(rng, 0, 0.55); // median 1, right-skewed
  // Map (0, ∞) → (0, 1) with a saturating curve; keeps most mass mid-range.
  const fraction = sample / (sample + 1);
  return lo + (hi - lo) * fraction;
}

/** Delay before starting an interaction (mouse approach / focus). */
export function preActionDelay(
  cfg: HumanizeConfig,
  rng: () => number = createRng(),
): number {
  const [lo, hi] = normalizeRange(cfg.preActionDelayMsRange, [80, 320]);
  return Math.round(uniform(rng, lo, hi));
}

/** Delay between two clicks of a double click. */
export function interClickDelay(rng: () => number = createRng()): number {
  return Math.round(uniform(rng, 40, 120));
}

/**
 * Keep a range ordered and non-negative. Falls back when the config is
 * malformed (e.g. [NaN, NaN]) so callers never get NaN delays.
 */
export function normalizeRange(
  range: [number, number] | undefined,
  fallback: [number, number],
): [number, number] {
  if (!range || range.length !== 2) return fallback;
  let lo = Number.isFinite(range[0]) ? range[0] : fallback[0];
  let hi = Number.isFinite(range[1]) ? range[1] : fallback[1];
  if (hi < lo) [lo, hi] = [hi, lo];
  lo = Math.max(0, lo);
  hi = Math.max(0, hi);
  return [lo, hi];
}
