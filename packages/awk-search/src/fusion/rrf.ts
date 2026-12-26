/**
 * Reciprocal Rank Fusion (RRF) implementation
 * Combines ranked results from multiple sources using RRF algorithm
 */

import { IFusionStrategy, FusionConfig, SearchResult, SearchResponse } from '../types.js';

/**
 * Build the identity key for one result during fusion.
 *
 * Query parameters are significant (a product or article URL usually carries an
 * id), so they are kept but sorted so reordered spellings still collide. The
 * fragment is dropped because it never reaches the server.
 *
 * @param url - result URL.
 * @returns a stable key.
 */
function normalizeFusionKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase();
    if ((parsed.protocol === 'http:' && parsed.port === '80') || (parsed.protocol === 'https:' && parsed.port === '443')) {
      parsed.port = '';
    }
    const pairs = [...parsed.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const search = new URLSearchParams();
    for (const [k, v] of pairs) search.append(k, v);
    const path = parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/$/, '');
    const qs = search.toString();
    return `${parsed.protocol}//${parsed.host}${path}${qs ? '?' + qs : ''}`;
  } catch {
    return url.toLowerCase().replace(/\/$/, '');
  }
}



/**
 * RRF Fusion Strategy
 * Implements the Reciprocal Rank Fusion algorithm:
 * score(d) = sum_{q in Q} 1 / (k + rank(d, q))
 * where k is a constant (typically 60)
 */
export class RRFFusionStrategy implements IFusionStrategy {
  public readonly name = 'rrf';
  private readonly k: number;

  constructor(config: FusionConfig) {
    this.k = config.rrfK ?? 60;
  }

  /**
   * Fuse results from multiple backends using RRF
   */
  fuse(responses: SearchResponse[], config: FusionConfig): SearchResult[] {
    if (responses.length === 0) return [];
    // NOTE: no single-response fast path — even one backend must receive an
    // RRF score so callers get a comparable 0..1 value.

    // Calculate RRF scores for each result
    const resultScores = new Map<string, { result: SearchResult; score: number; bestOriginalScore: number }>();

    for (const response of responses) {
      const source = response.source;
      const results = response.results;
      const seenInResponse = new Set<string>();

      // CONTRACT.md §3: `score = Σ_backend weight_b / (k + rank_b)`. The weight
      // is the backend's, so an expensive backend contributes less per rank than
      // a cheap one and a cost-aware roster actually changes the ranking. It used
      // to be hard-coded to 1, which made `BackendConfig.weight` decorative.
      const weight = config.weights?.[source] ?? 1;

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        if (!result) continue;
        const rank = i + 1; // 1-based rank
        const rrfScore = weight / (this.k + rank);

        const key = this.getResultKey(result);
        // One backend must not get two votes for the same URL in one response.
        if (seenInResponse.has(key)) continue;
        seenInResponse.add(key);
        const existing = resultScores.get(key);

        if (existing) {
          // Accumulate RRF score
          existing.score += rrfScore;
          // Contract §3: `sources` takes the union. Gather both rows' sources
          // *before* picking which row supplies the display fields — reading them
          // after `existing.result = result` would start the union from the
          // winner and silently drop the other backend's evidence.
          const union = [
            ...(existing.result.sources ?? [existing.result.source]),
            ...(result.sources ?? [result.source]),
          ].filter((v, i, all) => all.indexOf(v) === i);
          // Compare original relevance scores. `existing.result.score` has
          // already been replaced with the accumulated RRF score, so comparing
          // against it picked the wrong display row whenever scores were set.
          const incomingOriginal = result.score ?? 0;
          if (incomingOriginal > existing.bestOriginalScore) {
            existing.bestOriginalScore = incomingOriginal;
            existing.result = result;
          }
          existing.result = { ...existing.result, sources: union };
        } else {
          resultScores.set(key, {
            result: { ...result, score: rrfScore },
            score: rrfScore,
            bestOriginalScore: result.score ?? 0,
          });
        }
      }
    }

    // Sort by RRF score descending
    const fusedResults = Array.from(resultScores.values())
      .sort((a, b) => b.score - a.score)
      .map(({ result, score }) => ({ ...result, score }));

    return this.limitResults(this.normalizeScores(fusedResults), config.maxResults);
  }

  /** Scale accumulated scores into 0..1 so results are comparable across queries. */
  private normalizeScores(results: SearchResult[]): SearchResult[] {
    if (results.length === 0) return results;
    // A loop, not `Math.max(...array)` — the spread exhausts the call stack
    // around 12.5k elements, which turned one oversized backend response into a
    // RangeError that escaped `search()` instead of being reported as a failure.
    let max = -Infinity;
    for (const r of results) max = Math.max(max, r.score ?? 0);
    if (!(max > 0)) return results;
    return results.map((r) => ({ ...r, score: (r.score ?? 0) / max }));
  }

  /**
   * Generate a key for result deduplication.
   *
   * The query string is part of a page's identity — `?id=1` and `?id=2` are
   * different documents. Dropping it merged unrelated results into one entry,
   * which silently discarded one backend's contribution to the score.
   */
  private getResultKey(result: SearchResult): string {
    return normalizeFusionKey(result.url);
  }

  /**
   * Normalize URL for comparison
   */
  private normalizeUrl(url: string): string {
    try {
      const parsed = new URL(url);
      // Remove fragment, normalize protocol, lowercase host
      return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.pathname}${parsed.search}`.replace(/\/$/, '');
    } catch {
      return url.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
    }
  }

  /**
   * Limit results to maxResults
   */
  private limitResults(results: SearchResult[], maxResults?: number): SearchResult[] {
    if (maxResults && maxResults > 0) {
      return results.slice(0, maxResults);
    }
    return results;
  }
}

/**
 * Weighted Fusion Strategy
 * Combines results using configurable weights per backend
 */
export class WeightedFusionStrategy implements IFusionStrategy {
  public readonly name = 'weighted';
  private readonly weights: Record<string, number>;

  constructor(config: FusionConfig) {
    this.weights = config.weights || {};
  }

  fuse(responses: SearchResponse[], config: FusionConfig): SearchResult[] {
    if (responses.length === 0) return [];
    const resultScores = new Map<string, { result: SearchResult; score: number; bestOriginalScore: number }>();
    // Per-call weights win over the constructor ones: `SearchService` computes
    // them from the roster for this request and passes them in `config.weights`.
    // Reading only `this.weights` made the computed map dead and every backend
    // count as 1.
    const weights = config.weights ?? this.weights;

    for (const response of responses) {
      // `??`, not `||`: an explicit weight of 0 is valid (the roster accepts
      // non-negative weights) and must contribute 0, while only a missing id
      // falls back to 1. RRF already uses the same rule.
      const weight = weights[response.source] ?? 1;
      const results = response.results;
      const seenInResponse = new Set<string>();

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        if (!result) continue;
        // Position-based score with weight
        const positionScore = 1 / (i + 1);
        const weightedScore = positionScore * weight;

        const key = this.getResultKey(result);
        if (seenInResponse.has(key)) continue;
        seenInResponse.add(key);
        const existing = resultScores.get(key);

        if (existing) {
          existing.score += weightedScore;
          const incomingOriginal = result.score ?? 0;
          if (incomingOriginal > existing.bestOriginalScore) {
            existing.bestOriginalScore = incomingOriginal;
            existing.result = result;
          }
          // Contract §3: when duplicates are folded, `sources` takes the union.
          // The fusion sees duplicates before the dedupe pass does, so the union
          // has to happen here too — otherwise the second backend's evidence is
          // dropped before the merge stage ever sees it.
          const union = [...(existing.result.sources ?? [existing.result.source])];
          for (const src of result.sources ?? [result.source]) {
            if (!union.includes(src)) union.push(src);
          }
          existing.result = { ...existing.result, sources: union };
        } else {
          resultScores.set(key, {
            result: { ...result, score: weightedScore },
            score: weightedScore,
            bestOriginalScore: result.score ?? 0,
          });
        }
      }
    }

    const fusedResults = Array.from(resultScores.values())
      .sort((a, b) => b.score - a.score)
      .map(({ result, score }) => ({ ...result, score }));

    return this.limitResults(this.normalizeScores(fusedResults), config.maxResults);
  }

  /** Scale accumulated scores into 0..1 so results are comparable across queries. */
  private normalizeScores(results: SearchResult[]): SearchResult[] {
    if (results.length === 0) return results;
    let max = -Infinity;
    for (const r of results) max = Math.max(max, r.score ?? 0);
    if (!(max > 0)) return results;
    return results.map((r) => ({ ...r, score: (r.score ?? 0) / max }));
  }

  private getResultKey(result: SearchResult): string {
    // Same key as RRF: two strategies must not disagree about what is the same
    // document, or a backend's contribution is silently dropped by one of them.
    return normalizeFusionKey(result.url);
  }

  private limitResults(results: SearchResult[], maxResults?: number): SearchResult[] {
    if (maxResults && maxResults > 0) {
      return results.slice(0, maxResults);
    }
    return results;
  }
}

/**
 * Best Source Fusion Strategy
 * Simply takes results from the highest priority healthy backend
 */
export class BestSourceFusionStrategy implements IFusionStrategy {
  public readonly name = 'best';

  fuse(responses: SearchResponse[], config: FusionConfig): SearchResult[] {
    if (responses.length === 0) return [];

    // Sort responses by source priority (would need priority info)
    // For now, just use the first response
    const bestResponse = responses[0];
    if (!bestResponse) return [];
    return this.limitResults(bestResponse.results, config.maxResults);
  }

  private limitResults(results: SearchResult[], maxResults?: number): SearchResult[] {
    if (maxResults && maxResults > 0) {
      return results.slice(0, maxResults);
    }
    return results;
  }
}

/**
 * Fusion strategy factory
 */
export function createFusionStrategy(config: FusionConfig): IFusionStrategy {
  switch (config.strategy) {
    case 'rrf':
      return new RRFFusionStrategy(config);
    case 'weighted':
      return new WeightedFusionStrategy(config);
    case 'best':
      return new BestSourceFusionStrategy();
    default:
      throw new Error(`Unknown fusion strategy: ${config.strategy}`);
  }
}
