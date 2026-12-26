/**
 * Scroll simulation — pure functions.
 *
 * Wheel scrolling is inertial: the first notch is large, then momentum decays
 * and the user corrects with smaller flicks. We split `totalPx` into a random
 * number of decaying segments and expose the pauses between them separately.
 */

import { createRng, uniform, uniformInt } from './rng.js';
import type { HumanizeConfig } from '../types.js';
import { normalizeRange } from './keyboard.js';

/**
 * Split a scroll distance into human-like segments.
 *
 * - the segments sum exactly to `totalPx` (integer rounding fixed on the tail)
 * - negative distances scroll up; the sign is preserved
 * - deterministic for a given `rng`
 * - with `cfg.enabled === false` returns a single instant jump
 */
export function humanScrollSteps(
  totalPx: number,
  cfg: HumanizeConfig,
  rng: () => number = createRng(),
): number[] {
  const total = Number.isFinite(totalPx) ? Math.trunc(totalPx) : 0;
  if (!cfg.enabled) return [total];
  if (total === 0) return [0];

  const [minSteps, maxSteps] = normalizeRange(cfg.scrollingSteps, [3, 9]);
  const count = Math.max(1, uniformInt(rng, minSteps, maxSteps));

  // Inertial weights: early segments carry more distance, then decay.
  const weights: number[] = [];
  let weightSum = 0;
  for (let i = 0; i < count; i++) {
    const progress = count === 1 ? 0 : i / (count - 1);
    const inertia = Math.pow(1 - progress, 1.4) + 0.12;
    const noise = 0.75 + rng() * 0.5;
    const w = inertia * noise;
    weights.push(w);
    weightSum += w;
  }

  const magnitude = Math.abs(total);
  const sign = total < 0 ? -1 : 1;
  const deltas: number[] = [];
  let assigned = 0;
  for (let i = 0; i < count; i++) {
    if (i === count - 1) {
      // Tail absorbs rounding so the sum is exact.
      deltas.push((magnitude - assigned) * sign);
      break;
    }
    const raw = (weights[i] ?? 0) / weightSum;
    const px = Math.round(raw * magnitude);
    deltas.push(px * sign);
    assigned += px;
  }

  return deltas;
}

/**
 * Pauses (ms) *between* scroll segments — length is `steps - 1`, matching
 * `humanScrollSteps(totalPx, cfg, rng).length - 1`.
 */
export function scrollPauseDelays(
  segments: number,
  cfg: HumanizeConfig,
  rng: () => number = createRng(),
): number[] {
  if (segments <= 1) return [];
  const [lo, hi] = normalizeRange(cfg.preActionDelayMsRange, [80, 320]);
  const pauses: number[] = [];
  for (let i = 0; i < segments - 1; i++) {
    // Momentum phases are short; occasionally the user stops to read.
    const base = uniform(rng, lo * 0.35, hi * 0.9);
    const readingPause = rng() < 0.12 ? uniform(rng, 120, 500) : 0;
    pauses.push(Math.round(base + readingPause));
  }
  return pauses;
}

/** Total wall-clock time for a scroll sequence (sum of pauses). */
export function scrollDurationMs(
  segments: number,
  cfg: HumanizeConfig,
  rng: () => number = createRng(),
): number {
  return scrollPauseDelays(segments, cfg, rng).reduce((a, b) => a + b, 0);
}
