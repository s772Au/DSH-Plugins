/**
 * Circuit Breaker implementation
 * Prevents cascading failures by stopping requests to failing backends
 */

import {
  ICircuitBreaker,
  CircuitBreakerState,
  CircuitBreakerConfig,
  CircuitBreakerStats,
} from '../types.js';

/**
 * Circuit breaker implementation using the standard three-state pattern:
 * - Closed: Normal operation, requests pass through
 * - Open: Failing, requests fail fast
 * - Half-Open: Testing recovery, limited requests allowed
 */
export class CircuitBreaker implements ICircuitBreaker {
  public readonly name: string;
  private stateValue: CircuitBreakerState = 'closed';

  private readonly failureThreshold: number;
  private readonly successThreshold: number;
  private readonly timeoutMs: number;
  private readonly minRequests: number;

  // Statistics
  private totalRequests = 0;
  private successes = 0;
  private failures = 0;
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private lastFailureAt?: number;
  private lastSuccessAt?: number;
  private nextAttemptAt?: number;

  // For half-open state: track requests in current window
  private halfOpenRequests = 0;
  private halfOpenSuccesses = 0;

  constructor(name: string, config: CircuitBreakerConfig) {
    this.name = name;
    this.failureThreshold = config.failureThreshold;
    this.successThreshold = config.successThreshold;
    this.timeoutMs = config.timeoutMs;
    this.minRequests = config.minRequests;
  }

  /**
   * Get current circuit breaker state
   */
  get state(): CircuitBreakerState {
    // Check if we should transition from open to half-open
    if (this.stateValue === 'open' && this.nextAttemptAt && Date.now() >= this.nextAttemptAt) {
      this.transitionToHalfOpen();
    }
    return this.stateValue;
  }

  /**
   * Execute operation with circuit breaker protection.
   *
   * `options.signal` marks a caller cancel: an abort is not a backend fault, so
   * it must not advance `consecutiveFailures` (otherwise a few aborted searches
   * would open the breaker on a perfectly healthy backend).
   */
  async execute<T>(operation: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T> {
    // Check state before executing
    const currentState = this.state;

    if (currentState === 'open') {
      throw new Error(`Circuit breaker ${this.name} is OPEN`);
    }

    if (currentState === 'half-open' && this.halfOpenRequests >= this.successThreshold) {
      throw new Error(`Circuit breaker ${this.name} half-open limit reached`);
    }

    this.totalRequests++;
    this.halfOpenRequests++;

    try {
      const result = await operation();
      this.onSuccess();
      return result;
    } catch (error) {
      if (options?.signal?.aborted) {
        throw error;
      }
      this.onFailure();
      throw error;
    }
  }

  /**
   * Handle successful operation
   */
  private onSuccess(): void {
    this.successes++;
    this.consecutiveSuccesses++;
    this.consecutiveFailures = 0;
    this.lastSuccessAt = Date.now();

    if (this.stateValue === 'half-open') {
      this.halfOpenSuccesses++;
      if (this.halfOpenSuccesses >= this.successThreshold) {
        this.transitionToClosed();
      }
    }
  }

  /**
   * Handle failed operation
   */
  private onFailure(): void {
    this.failures++;
    this.consecutiveFailures++;
    this.consecutiveSuccesses = 0;
    this.lastFailureAt = Date.now();

    if (this.stateValue === 'half-open') {
      // Any failure in half-open goes back to open
      this.transitionToOpen();
    } else if (this.stateValue === 'closed') {
      // Check if we should open the circuit
      const minRequestsMet = this.totalRequests >= this.minRequests;
      if (minRequestsMet && this.consecutiveFailures >= this.failureThreshold) {
        this.transitionToOpen();
      }
    }
  }

  /**
   * Transition to closed state (normal operation)
   */
  private transitionToClosed(): void {
    this.stateValue = 'closed';
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.halfOpenRequests = 0;
    this.halfOpenSuccesses = 0;
    this.nextAttemptAt = undefined;
  }

  /**
   * Transition to open state (failing)
   */
  private transitionToOpen(): void {
    this.stateValue = 'open';
    this.nextAttemptAt = Date.now() + this.timeoutMs;
    this.halfOpenRequests = 0;
    this.halfOpenSuccesses = 0;
  }

  /**
   * Transition to half-open state (testing recovery)
   */
  private transitionToHalfOpen(): void {
    this.stateValue = 'half-open';
    this.halfOpenRequests = 0;
    this.halfOpenSuccesses = 0;
    this.consecutiveSuccesses = 0;
  }

  /**
   * Get current statistics
   */
  getStats(): CircuitBreakerStats {
    return {
      state: this.state,
      totalRequests: this.totalRequests,
      successes: this.successes,
      failures: this.failures,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      lastFailureAt: this.lastFailureAt,
      lastSuccessAt: this.lastSuccessAt,
      nextAttemptAt: this.nextAttemptAt,
    };
  }

  /**
   * Reset circuit breaker to initial state
   */
  /**
   * Close the breaker and clear its counters.
   *
   * @param options - `keepStats` preserves the cumulative request/failure counts
   *   so an operator can still read the error rate after a manual reset. The
   *   previous behaviour always zeroed them, which erased the very evidence a
   *   reset was meant to inspect.
   */
  /**
   * Record an external health-check result through the normal state machine.
   *
   * A healthy probe does NOT force the breaker closed. A closed breaker stays
   * closed; an open one is unblocked so the next request performs the standard
   * half-open probe; a half-open one counts a success. This keeps
   * `forceClose()` for genuine operator resets only, so the breaker's state
   * remains the single source of truth for recovery.
   *
   * @param healthy - the probe result.
   */
  recordHealthProbe(healthy: boolean): void {
    if (healthy) {
      if (this.stateValue === 'open') {
        // Allow the next request through as a probe instead of skipping recovery.
        this.nextAttemptAt = 0;
        this.stateValue = 'half-open';
        this.halfOpenRequests = 0;
        this.halfOpenSuccesses = 0;
        return;
      }
      if (this.stateValue === 'half-open') {
        this.onSuccess();
      }
      // A closed breaker needs no action: it is already serving traffic.
      return;
    }
    this.onFailure();
  }

  reset(options: { keepStats?: boolean } = {}): void {
    const keepStats = options.keepStats === true;
    this.stateValue = 'closed';
    if (!keepStats) {
      this.totalRequests = 0;
      this.successes = 0;
      this.failures = 0;
      this.lastSuccessAt = undefined;
    }
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.lastFailureAt = undefined;
    this.nextAttemptAt = undefined;
    this.halfOpenRequests = 0;
    this.halfOpenSuccesses = 0;
  }

  /**
   * Force circuit breaker open
   */
  forceOpen(): void {
    this.transitionToOpen();
  }

  /**
   * Force circuit breaker closed
   */
  forceClose(): void {
    this.transitionToClosed();
  }

  /**
   * Check if circuit allows requests
   */
  isAvailable(): boolean {
    const currentState = this.stateValue;
    if (currentState === 'closed') return true;
    if (currentState === 'half-open') return this.halfOpenRequests < this.successThreshold;
    return false;
  }
}

/**
 * Circuit breaker manager for multiple backends
 */
export class CircuitBreakerManager {
  private breakers = new Map<string, CircuitBreaker>();
  private defaultConfig: CircuitBreakerConfig;

  constructor(defaultConfig: CircuitBreakerConfig) {
    this.defaultConfig = defaultConfig;
  }

  /**
   * Get or create circuit breaker for a backend
   */
  getBreaker(name: string, config?: Partial<CircuitBreakerConfig>): CircuitBreaker {
    let breaker = this.breakers.get(name);
    if (!breaker) {
      const mergedConfig = { ...this.defaultConfig, ...config };
      breaker = new CircuitBreaker(name, mergedConfig);
      this.breakers.set(name, breaker);
    }
    return breaker;
  }

  /**
   * Get circuit breaker by name
   */
  get(name: string): CircuitBreaker | undefined {
    return this.breakers.get(name);
  }

  /**
   * Get all circuit breakers
   */
  getAll(): Map<string, CircuitBreaker> {
    return new Map(this.breakers);
  }

  /**
   * Get stats for all breakers
   */
  getAllStats(): Record<string, CircuitBreakerStats> {
    const stats: Record<string, CircuitBreakerStats> = {};
    for (const [name, breaker] of this.breakers) {
      stats[name] = breaker.getStats();
    }
    return stats;
  }

  /**
   * Reset all circuit breakers
   */
  /**
   * Reset every breaker.
   *
   * @param options - `keepStats` preserves cumulative counters for error-rate
   *   visibility after a manual reset.
   */
  resetAll(options: { keepStats?: boolean } = {}): void {
    for (const breaker of this.breakers.values()) {
      breaker.reset(options);
    }
  }

  /**
   * Reset specific circuit breaker
   */
  reset(name: string, options: { keepStats?: boolean } = {}): boolean {
    const breaker = this.breakers.get(name);
    if (breaker) {
      breaker.reset(options);
      return true;
    }
    return false;
  }

  /**
   * Remove circuit breaker
   */
  remove(name: string): boolean {
    return this.breakers.delete(name);
  }

  /**
   * Check if all breakers are healthy
   */
  allHealthy(): boolean {
    for (const breaker of this.breakers.values()) {
      if (breaker.getStats().state !== 'closed') {
        return false;
      }
    }
    return true;
  }
}
