/**
 * Mouse trajectory simulation — pure functions, no Playwright dependency.
 *
 * A real pointer does not travel in a straight line: it bows, overshoots
 * slightly, and vibrates. We model the path with a cubic Bézier whose control
 * points are pushed along the path normal, then add bounded jitter that fades
 * to zero at both endpoints so the cursor lands exactly on target.
 */

import { clamp, createRng, uniform } from './rng.js';

export interface Point {
  x: number;
  y: number;
}

export interface BezierPathOptions {
  /** Extra bow applied to the control points, in px. */
  curvaturePx?: number;
  /** Ease-in/out the step spacing so the cursor accelerates then decelerates. */
  easing?: boolean;
}

/**
 * Build a human-like pointer path from `from` to `to`.
 *
 * - exactly `steps` points are returned (0 for `steps <= 0`)
 * - the first point equals `from`, the last equals `to` (no jitter on endpoints)
 * - deterministic for a given `rng`
 */
export function bezierPath(
  from: Point,
  to: Point,
  steps: number,
  jitter: number,
  rng: () => number = createRng(),
  options: BezierPathOptions = {},
): Point[] {
  const count = Math.max(0, Math.floor(steps));
  if (count === 0) return [];
  if (count === 1) return [{ x: from.x, y: from.y }];

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);

  // Perpendicular unit vector (straight up for a horizontal move).
  const nx = distance === 0 ? 0 : -dy / distance;
  const ny = distance === 0 ? 0 : dx / distance;

  const curvature = options.curvaturePx ?? Math.min(120, distance * 0.18);
  const bow1 = curvature * (0.55 + rng() * 0.45);
  const bow2 = curvature * (0.35 + rng() * 0.5);
  const along1 = 0.28 + rng() * 0.1;
  const along2 = 0.68 + rng() * 0.1;

  const p0 = { x: from.x, y: from.y };
  const p3 = { x: to.x, y: to.y };
  const p1 = {
    x: from.x + dx * along1 + nx * bow1,
    y: from.y + dy * along1 + ny * bow1,
  };
  const p2 = {
    x: from.x + dx * along2 + nx * bow2,
    y: from.y + dy * along2 + ny * bow2,
  };

  // `Math.max(0, NaN)` is NaN, which silently poisons every coordinate. Treat a
  // non-finite jitter as "no jitter" instead of emitting unusable points.
  const safeJitter = Number.isFinite(jitter) ? Math.max(0, jitter) : 0;
  const points: Point[] = [];

  for (let i = 0; i < count; i++) {
    const rawT = i / (count - 1);
    const t = options.easing === false ? rawT : easeInOutCubic(rawT);
    const point = cubicAt(p0, p1, p2, p3, t);

    if (i === 0) {
      points.push({ x: from.x, y: from.y });
      continue;
    }
    if (i === count - 1) {
      points.push({ x: to.x, y: to.y });
      continue;
    }

    // Fade jitter in the middle of the path; keep endpoints exact.
    const envelope = Math.sin(Math.PI * t);
    const offsetX = uniform(rng, -safeJitter, safeJitter) * envelope;
    const offsetY = uniform(rng, -safeJitter, safeJitter) * envelope;
    points.push({ x: point.x + offsetX, y: point.y + offsetY });
  }

  return points;
}

function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Split a path into short hover segments with per-segment dwell times.
 * Pure: returns the delays only, so middleware can `await sleep()`.
 */
export function hoverDelays(
  steps: number,
  durationMs: number,
  rng: () => number = createRng(),
): number[] {
  const count = Math.max(1, Math.floor(steps));
  if (durationMs <= 0) return new Array<number>(count).fill(0);
  const weights: number[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const w = 0.6 + rng();
    weights.push(w);
    total += w;
  }
  return weights.map((w) => (w / total) * durationMs);
}

/** Clamp a coordinate to a viewport (used by middleware before dispatching moves). */
export function clampPoint(p: Point, width: number, height: number): Point {
  return {
    x: clamp(p.x, 0, Math.max(0, width)),
    y: clamp(p.y, 0, Math.max(0, height)),
  };
}
