/**
 * Humanization middleware.
 *
 * The simulation functions are pure; this module is the thin layer that turns
 * their output into real Playwright calls *when a page is available*, and into
 * a no-op plan otherwise. That split is what lets the whole package be tested
 * without browser binaries (CONTRACT.md §7 requirement 6).
 */

import { sleep } from '@awk/core';
import type { HumanizeConfig, TypingOptions } from '../types.js';
import { DEFAULT_HUMANIZE_CONFIG, resolveHumanizeConfig } from '../defaults.js';
import type { PwPage } from '../pw/types.js';
import { bezierPath, clampPoint, hoverDelays, type Point } from './mouse.js';
import { humanTypingDelays, interClickDelay, preActionDelay } from './keyboard.js';
import { humanScrollSteps, scrollPauseDelays } from './scroll.js';
import { createRng, uniform, uniformInt, type SeededRng } from './rng.js';

export interface ScrollPlan {
  deltas: number[];
  pauses: number[];
}

export interface TypingPlan {
  delays: number[];
  totalMs: number;
}

export interface MousePlan {
  points: Point[];
  delays: number[];
}

export interface HumanizerOptions {
  config?: Partial<HumanizeConfig>;
  /** Injectable sleep (tests pass a recording no-op). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable rng for fully deterministic tests. */
  rng?: () => number;
}

export interface Humanizer {
  readonly config: HumanizeConfig;
  readonly rng: SeededRng;
  /** Plan a pointer path without touching a browser. */
  planMouse(from: Point, to: Point): MousePlan;
  /** Plan per-key delays without touching a browser. */
  planTyping(text: string, opts?: TypingOptions): TypingPlan;
  /** Plan inertial scroll segments without touching a browser. */
  planScroll(totalPx: number): ScrollPlan;
  /** Wait the configured pre-action delay. */
  preAction(): Promise<void>;
  /** Move the pointer along a Bezier path (no-op when `page` is undefined). */
  moveMouse(page: PwPage | undefined, from: Point, to: Point): Promise<void>;
  /** Click at a point with a human approach path. */
  clickPoint(
    page: PwPage | undefined,
    from: Point,
    to: Point,
    opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number },
  ): Promise<void>;
  /** Type text with human delays; returns the total simulated time. */
  typeInto(page: PwPage | undefined, text: string, opts?: TypingOptions): Promise<number>;
  /** Scroll by pixels in human-like segments. */
  scrollBy(page: PwPage | undefined, totalPx: number): Promise<void>;
  /** Wheel scroll exactly to an absolute offset. */
  scrollTo(page: PwPage | undefined, targetY: number, currentY: number): Promise<void>;
  /** Random point inside a box, avoiding the dead centre. */
  pointInBox(box: { x: number; y: number; width: number; height: number }): Point;
}

export function createHumanizer(options: HumanizerOptions = {}): Humanizer {
  const config = resolveHumanizeConfig(options.config);
  // Wrap a caller-supplied plain function so the public `rng` always exposes
  // snapshot/restore, whatever was injected.
  const baseRng = options.rng ?? createRng(config.seed);
  const rng: SeededRng =
    typeof (baseRng as Partial<SeededRng>).snapshot === 'function'
      ? (baseRng as SeededRng)
      : Object.assign(baseRng as () => number, {
          snapshot: () => 0,
          restore: () => {},
        });
  const sleepFn = options.sleepFn ?? ((ms: number) => sleep(ms));
  const enabled = config.enabled;

  const planMouse = (from: Point, to: Point): MousePlan => {
    const [minSteps, maxSteps] = config.mouseSteps;
    const steps = uniformInt(rng, minSteps, maxSteps);
    const points = bezierPath(from, to, steps, config.mouseJitterPx, rng);
    const delays = hoverDelays(points.length, 0, rng);
    return { points, delays };
  };

  const planTyping = (text: string, opts?: TypingOptions): TypingPlan => {
    const chars = Array.from(text).length;
    if (!enabled || opts?.humanize === false) {
      const fixed = Math.max(0, opts?.delayMs ?? 0);
      return { delays: new Array<number>(chars).fill(fixed), totalMs: fixed * chars };
    }
    let delays = humanTypingDelays(text, config, rng);
    if (opts?.delayMs !== undefined) {
      // An explicit delay acts as a floor, never a cap.
      delays = delays.map((d) => Math.max(d, opts.delayMs ?? 0));
    }
    return { delays, totalMs: delays.reduce((a, b) => a + b, 0) };
  };

  const planScroll = (totalPx: number): ScrollPlan => {
    const deltas = humanScrollSteps(totalPx, config, rng);
    return { deltas, pauses: scrollPauseDelays(deltas.length, config, rng) };
  };

  const preAction = async (): Promise<void> => {
    if (!enabled) return;
    await sleepFn(preActionDelay(config, rng));
  };

  const moveMouse = async (
    page: PwPage | undefined,
    from: Point,
    to: Point,
  ): Promise<void> => {
    const plan = planMouse(from, to);
    if (!page || !enabled) return;
    for (const point of plan.points) {
      await page.mouse.move(point.x, point.y);
    }
    // Settle at the exact target so the next click lands where intended.
    await page.mouse.move(to.x, to.y);
  };

  const clickPoint = async (
    page: PwPage | undefined,
    from: Point,
    to: Point,
    opts: { button?: 'left' | 'right' | 'middle'; clickCount?: number } = {},
  ): Promise<void> => {
    await preAction();
    await moveMouse(page, from, to);
    if (!page) return;
    const button = opts.button ?? 'left';
    if (!enabled) {
      await page.mouse.click(to.x, to.y, {
        button,
        clickCount: opts.clickCount ?? 1,
      });
      return;
    }
    const count = Math.max(1, opts.clickCount ?? 1);
    for (let i = 0; i < count; i++) {
      if (i > 0) await sleepFn(interClickDelay(rng));
      await page.mouse.down({ button });
      await sleepFn(uniform(rng, 20, 70));
      await page.mouse.up({ button });
    }
  };

  const typeInto = async (
    page: PwPage | undefined,
    text: string,
    opts?: TypingOptions,
  ): Promise<number> => {
    const plan = planTyping(text, opts);
    const chars = Array.from(text);
    if (!page || !enabled) {
      if (page && opts?.delayMs) await page.keyboard.type(text, { delay: opts.delayMs });
      else if (page) await page.keyboard.type(text);
      return plan.totalMs;
    }
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i] ?? '';
      const delay = plan.delays[i] ?? 0;
      if (delay > 0) await sleepFn(delay);
      if (ch === '\n' || ch === '\r') await page.keyboard.press('Enter');
      else await page.keyboard.type(ch);
    }
    return plan.totalMs;
  };

  const scrollBy = async (page: PwPage | undefined, totalPx: number): Promise<void> => {
    const plan = planScroll(totalPx);
    if (!page) {
      return;
    }
    // Prefer the real wheel event: it reaches infinite-scroll, lazy-load and
    // analytics hooks that listen for `wheel`, so the interaction is genuinely
    // human-shaped on the input side too. `page.mouse` is absent on the facade
    // sandbox proxy, which used to make this path throw and leave the page
    // unmoved while still reporting success — so fall back to an in-page
    // `window.scrollBy` there. Either way the pacing is the same human plan.
    const wheel = typeof page.mouse?.wheel === 'function' ? page.mouse.wheel.bind(page.mouse) : undefined;
    const canEvaluate = typeof page.evaluate === 'function';
    if (wheel !== undefined) {
      for (let i = 0; i < plan.deltas.length; i++) {
        await wheel(0, plan.deltas[i] ?? 0);
        const pause = plan.pauses[i];
        if (pause) await sleepFn(pause);
      }
      return;
    }
    if (!canEvaluate) return;
    for (let i = 0; i < plan.deltas.length; i++) {
      const step = plan.deltas[i] ?? 0;
      await page
        .evaluate(`(window.scrollBy ? window.scrollBy(0, ${step}) : 0)`)
        .catch(() => undefined);
      const pause = plan.pauses[i];
      if (pause) await sleepFn(pause);
    }
  };

  const scrollTo = async (
    page: PwPage | undefined,
    targetY: number,
    currentY: number,
  ): Promise<void> => {
    const delta = targetY - currentY;
    if (delta === 0) return;
    await scrollBy(page, delta);
  };

  const pointInBox = (box: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Point => {
    const insetX = Math.min(box.width * 0.25, 12);
    const insetY = Math.min(box.height * 0.25, 12);
    return {
      x: box.x + insetX + rng() * Math.max(0, box.width - insetX * 2),
      y: box.y + insetY + rng() * Math.max(0, box.height - insetY * 2),
    };
  };

  return {
    config,
    rng,
    planMouse,
    planTyping,
    planScroll,
    preAction,
    moveMouse,
    clickPoint,
    typeInto,
    scrollBy,
    scrollTo,
    pointInBox,
  };
}

/** A disabled humanizer — used for tests and `humanize.enabled === false`. */
export function createPassthroughHumanizer(): Humanizer {
  return createHumanizer({
    config: { ...DEFAULT_HUMANIZE_CONFIG, enabled: false },
    sleepFn: async () => {},
  });
}

/**
 * Convenience: clamp a planned point into the viewport. Kept here (rather than
 * in mouse.ts) so consumers get it from one place.
 */
export function clampToViewport(point: Point, page: PwPage | undefined): Point {
  if (!page) return point;
  // Playwright does not expose the viewport synchronously; 1920x1080 is the
  // sane default and Playwright itself clamps out-of-bounds coordinates.
  return clampPoint(point, 1920, 1080);
}
