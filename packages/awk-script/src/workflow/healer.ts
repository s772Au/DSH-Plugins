/**
 * Heuristic selector healer.
 *
 * When a selector breaks (site redesign, A/B test, translated copy), the engine
 * asks the healer for alternatives based on the *live* page snapshot. This
 * implementation is deliberately dependency-free and offline:
 *
 * 1. extract a "signal" from the failed selector (id / test-id / class / text /
 *    role / tag / attribute value);
 * 2. score every interactive element in the snapshot against that signal
 *    (exact → substring → token overlap → character similarity);
 * 3. return the best candidates as ready-to-use selectors.
 *
 * It is intentionally not clever — a model-backed healer can be injected later
 * via the `ISelectorHealer` interface.
 */

import { ok } from '@awk/core';
import type { AwkResult } from '@awk/core';
import type { ISelectorHealer, InteractiveElement, PageSnapshot } from '../types.js';

export interface HeuristicHealerOptions {
  /** Maximum candidates returned. Default 5. */
  maxCandidates?: number;
  /** Minimum score in [0, 1] for a candidate to be returned. Default 0.3. */
  minScore?: number;
}

interface SelectorSignal {
  raw: string;
  id?: string;
  testId?: string;
  name?: string;
  classes: string[];
  role?: string;
  text?: string;
  tag?: string;
  attributes: Record<string, string>;
  /** Fallback human-ish string (e.g. the text content of `:has-text(...)`). */
  phrase?: string;
}

interface ScoredCandidate {
  element: InteractiveElement;
  score: number;
}

export function createHeuristicHealer(opts: HeuristicHealerOptions = {}): ISelectorHealer {
  const maxCandidates = Math.max(1, opts.maxCandidates ?? 5);
  const minScore = clamp01(opts.minScore ?? 0.3);

  return {
    async heal(selector: string, snapshot: PageSnapshot): Promise<AwkResult<string[]>> {
      const elements = snapshot.interactive ?? [];
      if (elements.length === 0) return ok([]);

      const signal = parseSelector(selector);
      const scored: ScoredCandidate[] = [];

      for (const element of elements) {
        const score = scoreElement(signal, element);
        if (score >= minScore) scored.push({ element, score });
      }

      // Fallback: when nothing shares a usable signal with the broken selector
      // (a renamed `#id` against a snapshot whose only control is
      // `button[type=submit]` named "Submit" scores 0 everywhere), offering the
      // page's interactive controls is still better than giving up: the engine
      // tries each in turn and reports the original error if they all fail, so a
      // wrong guess costs one attempt while a right one saves the run.
      if (scored.length === 0) {
        for (const element of elements) {
          const role = (element.role ?? '').toLowerCase();
          const isControl =
            role === 'button' ||
            role === 'link' ||
            role === 'textbox' ||
            role === 'checkbox' ||
            role === 'radio' ||
            role === 'combobox' ||
            role === 'menuitem' ||
            role === 'tab' ||
            /^input|^button|^select|^textarea|^a/i.test(element.selector);
          if (isControl) scored.push({ element, score: minScore });
        }
      }

      scored.sort((a, b) => b.score - a.score || a.element.selector.localeCompare(b.element.selector));

      const seen = new Set<string>();
      const candidates: string[] = [];
      for (const { element } of scored) {
        if (seen.has(element.selector)) continue;
        seen.add(element.selector);
        candidates.push(element.selector);
        if (candidates.length >= maxCandidates) break;
      }

      return ok(candidates);
    },
  };
}

// ---------------------------------------------------------------------------
// Selector parsing
// ---------------------------------------------------------------------------

const SIMPLE_SELECTOR = /^(?:[a-z][\w-]*)?(?:#[\w-]+)?(?:\.[\w-]+)*/i;

export function parseSelector(selector: string): SelectorSignal {
  const raw = selector.trim();
  const signal: SelectorSignal = { raw, classes: [], attributes: {} };

  // :has-text("...") / :text("...") / text=...
  const textMatch =
    /:has-text\(\s*["']([^"']+)["']\s*\)/i.exec(raw) ??
    /:text\(\s*["']([^"']+)["']\s*\)/i.exec(raw) ??
    /^text=["']?([^"']+)["']?$/i.exec(raw) ??
    /^text=(.+)$/i.exec(raw);
  if (textMatch?.[1]) signal.phrase = textMatch[1].trim();

  // [attr="value"] pairs
  const attrRe = /\[\s*([\w-]+)\s*(?:[*^$~|]?=\s*["']([^"']*)["'])?\s*\]/g;
  let attr: RegExpExecArray | null;
  while ((attr = attrRe.exec(raw)) !== null) {
    const name = (attr[1] ?? '').toLowerCase();
    const value = attr[2];
    if (!name) continue;
    if (value !== undefined) {
      signal.attributes[name] = value;
      if (name === 'id') signal.id = value;
      else if (name === 'name') signal.name = value;
      else if (name === 'role') signal.role = value;
      else if (name === 'data-testid' || name === 'data-test-id' || name === 'data-test') {
        signal.testId = value;
      }
    }
  }

  // Strip pseudo/attribute parts before looking at the tag/id/class prefix.
  const head = SIMPLE_SELECTOR.exec(raw.split(/[\s>+~[]/)[0] ?? raw)?.[0] ?? '';
  const idMatch = /#([\w-]+)/.exec(head);
  if (idMatch?.[1] && !signal.id) signal.id = idMatch[1];

  const classMatches = head.matchAll(/\.([\w-]+)/g);
  for (const m of classMatches) {
    if (m[1]) signal.classes.push(m[1]);
  }

  const tagMatch = /^([a-z][\w-]*)/i.exec(head);
  if (tagMatch?.[1]) signal.tag = tagMatch[1].toLowerCase();

  // A bare selector with no structure is probably text: `button:has-text(...)`
  // already handled; also support `aria/Name` and `#id`.
  if (!signal.phrase && !signal.id && !signal.testId && !signal.name) {
    const plain = raw.replace(/^[a-z][\w-]*/i, '').trim();
    if (plain && !/[#.[\]>+~:]/.test(plain)) signal.phrase = plain;
  }

  return signal;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export function scoreElement(signal: SelectorSignal, element: InteractiveElement): number {
  let best = 0;

  const id = signal.id;
  if (id) {
    // An id often appears verbatim as `#id` inside the candidate's selector.
    if (element.selector.includes(`#${id}`)) best = Math.max(best, 1);
    best = Math.max(
      best,
      exactOrContains(id, element.selector) ? 1 : similarity(id, element.selector) * 0.85,
    );
    // A renamed id (`#addToCart` → `#add-to-cart`) still matches by words,
    // and the accessible name is the strongest human-facing signal.
    best = Math.max(best, similarity(id, element.name) * 0.95);
  }

  const testId = signal.testId;
  if (testId) {
    if (element.selector.includes(testId)) best = Math.max(best, 1);
    else best = Math.max(best, similarity(testId, element.selector) * 0.7);
  }

  if (signal.name) {
    if (element.selector.includes(signal.name)) best = Math.max(best, 0.95);
  }

  if (signal.role) {
    const roleMatch = similarity(signal.role, element.role);
    if (roleMatch > 0.8) best = Math.max(best, 0.75 + roleMatch * 0.2);
  }

  const phrase = signal.phrase ?? signal.attributes['aria-label'] ?? signal.attributes['title'];
  if (phrase) {
    const textScore = Math.max(
      similarity(phrase, element.name),
      containsScore(phrase, element.name),
      element.value ? similarity(phrase, element.value) : 0,
    );
    best = Math.max(best, textScore);
  }

  if (signal.attributes['placeholder'] || signal.attributes['title']) {
    const hint = signal.attributes['placeholder'] ?? signal.attributes['title'] ?? '';
    if (hint) best = Math.max(best, similarity(hint, element.name) * 0.9);
  }

  for (const cls of signal.classes) {
    if (element.selector.includes(`.${cls}`)) best = Math.max(best, 0.9);
    else best = Math.max(best, similarity(cls, element.selector) * 0.5);
  }

  // Weak tag agreement — only counts when the role also agrees.
  if (signal.tag && !signal.role) {
    const tag = signal.tag;
    const tagRole = TAG_ROLE[tag];
    if (tagRole && tagRole === element.role) best = Math.max(best, 0.5);
  }

  return clamp01(best);
}

const TAG_ROLE: Record<string, string> = {
  a: 'link',
  button: 'button',
  input: 'textbox',
  textarea: 'textbox',
  select: 'combobox',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  img: 'img',
  form: 'form',
  nav: 'navigation',
};

function exactOrContains(needle: string, haystack: string): boolean {
  const a = needle.toLowerCase();
  const b = haystack.toLowerCase();
  return a === b || b.includes(a);
}

/** 1 for an exact (case-insensitive) match, 0.9 for a substring hit. */
function containsScore(needle: string, haystack: string): number {
  const a = needle.toLowerCase().trim();
  const b = haystack.toLowerCase().trim();
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.includes(a) || a.includes(b)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return 0.75 + ratio * 0.2;
  }
  return 0;
}

/** Blended token + trigram similarity in [0, 1]. */
export function similarity(a: string, b: string): number {
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return 0;
  if (left === right) return 1;

  const tokenScore = jaccard(new Set(left.split(' ')), new Set(right.split(' ')));
  const triScore = trigramSimilarity(left, right);
  return clamp01(tokenScore * 0.45 + triScore * 0.55);
}

/**
 * Normalise a selector/name for comparison: split camelCase and
 * kebab/snake/dot separators into words, lowercase, drop punctuation.
 * `addToCart`, `add-to-cart` and `#add_to_cart` all become `add to cart`.
 */
function normalize(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function trigramSimilarity(a: string, b: string): number {
  const setA = trigrams(a);
  const setB = trigrams(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const gram of setA) if (setB.has(gram)) shared++;
  return shared / Math.max(setA.size, setB.size);
}

function trigrams(value: string): Set<string> {
  const compact = value.replace(/\s+/g, ' ');
  const out = new Set<string>();
  if (compact.length < 3) {
    if (compact) out.add(compact);
    return out;
  }
  for (let i = 0; i <= compact.length - 3; i++) {
    out.add(compact.slice(i, i + 3));
  }
  return out;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}
