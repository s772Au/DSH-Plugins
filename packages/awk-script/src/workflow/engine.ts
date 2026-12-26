/**
 * Workflow engine — the browser↔model loop.
 *
 * Each iteration: snapshot → prompt → model → validate action → execute →
 * record step. The loop ends on `finish`, `fail`, `maxSteps`, `timeout`, or an
 * abort. Nothing here imports Playwright: it only needs `ScriptSession`, which
 * is why the whole loop is testable with a mock session and a scripted model
 * (CONTRACT.md §7 requirement 6).
 */

import { err, ok } from '@awk/core';
import type { AwkError, AwkResult } from '@awk/core';
import type {
  HumanizeConfig,
  ISessionPool,
  ISelectorHealer,
  ITraceRecorder,
  ModelProvider,
  ModelResponse,
  ScriptSession,
  WorkflowEngine,
  WorkflowEvent,
  WorkflowOptions,
  WorkflowResult,
  WorkflowStep,
} from '../types.js';
import { resolveWorkflowOptions } from '../defaults.js';
import { parseDecision, toWorkflowAction, WORKFLOW_ACTION_JSON_SCHEMA } from './action-schema.js';
import { buildWorkflowPrompt, renderSnapshot, WORKFLOW_SYSTEM_PROMPT } from './prompt.js';
import { executeAction, safeSnapshot } from './executor.js';
import { createHeuristicHealer } from './healer.js';
import { isExpertExposable } from '../api/session.js';
import { isHumanizeAwarePool } from '../pool/session-pool.js';

export interface WorkflowEngineOptions {
  provider: ModelProvider;
  pool: ISessionPool;
  humanize?: Partial<HumanizeConfig>;
  /** Injected healer (defaults to the heuristic one). */
  healer?: ISelectorHealer;
  trace?: ITraceRecorder;
}

interface RunContext {
  instruction: string;
  opts: WorkflowOptions;
  session: ScriptSession;
  ownsSession: boolean;
  startedAt: number;
  deadline: number;
  steps: WorkflowStep[];
  modelCalls: number;
  released: boolean;
}

type StopResult<T> =
  | { kind: 'value'; value: T }
  | { kind: 'aborted' }
  | { kind: 'timeout' }
  | { kind: 'rejected'; error: unknown };

/**
 * Await `promise`, but stop waiting when the caller aborts or the workflow
 * deadline passes. The engine used to check stop conditions only between steps,
 * so a model call or Playwright action that ignored the signal could outlive
 * `timeoutMs` (or hang forever) and a late `finish` was even reported as
 * success. The underlying promise keeps running; its settlement is observed so
 * a late rejection is never unhandled.
 */
function waitWithStop<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<StopResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: StopResult<T>): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: 'aborted' });
    if (signal?.aborted) {
      finish({ kind: 'aborted' });
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(deadline)) {
      const remaining = Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647);
      timer = setTimeout(() => finish({ kind: 'timeout' }), remaining);
      (timer as { unref?: () => void }).unref?.();
    }
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error) => finish({ kind: 'rejected', error }),
    );
  });
}

export function createWorkflowEngine(options: WorkflowEngineOptions): WorkflowEngine {
  const { provider, pool } = options;
  const healer = options.healer ?? createHeuristicHealer();
  const trace = options.trace;

  // Push engine-level humanize overrides down to the pool when it supports it,
  // so sessions the engine acquires use the same simulation config.
  if (options.humanize && isHumanizeAwarePool(pool)) {
    pool.setHumanize(options.humanize);
  }

  const prepare = async (
    instruction: string,
    rawOpts: Partial<WorkflowOptions>,
  ): Promise<AwkResult<RunContext>> => {
    const opts = resolveWorkflowOptions(rawOpts);
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(1, opts.timeoutMs);
    if (opts.signal?.aborted) return err('WORKFLOW_ABORTED', 'workflow aborted by signal');

    let session = opts.session;
    let ownsSession = false;
    if (!session) {
      const pendingAcquire = pool.acquire();
      const raced = await waitWithStop(pendingAcquire, opts.signal, deadline);
      if (raced.kind !== 'value') {
        // A session that arrives after the workflow gave up would otherwise leak:
        // release it as soon as the pool hands it over.
        void pendingAcquire.then(
          (late) => {
            if (late.ok) void Promise.resolve(pool.release(late.value.id)).catch(() => undefined);
          },
          () => undefined,
        );
        if (raced.kind === 'rejected') throw raced.error;
        if (raced.kind === 'aborted') {
          return err('WORKFLOW_ABORTED', 'workflow aborted while acquiring a session');
        }
        return err(
          'SCRIPT_TIMEOUT',
          `workflow exceeded timeoutMs (${opts.timeoutMs}) while acquiring a session`,
        );
      }
      const acquired = raced.value;
      if (!acquired.ok) return acquired;
      session = acquired.value;
      ownsSession = true;
    }

    const ctx: RunContext = {
      instruction,
      opts,
      session,
      ownsSession,
      startedAt,
      deadline,
      steps: [],
      modelCalls: 0,
      released: false,
    };

    // Optional initial navigation so the model starts from a real page.
    if (opts.startUrl) {
      const started = Date.now();
      const startUrl = opts.startUrl;
      const activeSession = session;
      const racedNav = await waitWithStop(
        // Promise.resolve().then(...) turns a synchronous throw from a custom
        // session into a rejection so the owned session is still released below.
        Promise.resolve().then(() =>
          activeSession.basic.goto(startUrl, { waitUntil: 'domcontentloaded' }),
        ),
        opts.signal,
        deadline,
      );
      if (racedNav.kind !== 'value') {
        // The context was never handed to the loop, so release the owned session
        // here instead of leaking it on an early abort/timeout/rejection.
        if (ownsSession) {
          try {
            await pool.release(session.id);
          } catch {
            /* best effort */
          }
        }
        if (racedNav.kind === 'rejected') throw racedNav.error;
        if (racedNav.kind === 'aborted') {
          return err('WORKFLOW_ABORTED', 'workflow aborted during initial navigation');
        }
        return err(
          'SCRIPT_TIMEOUT',
          `workflow exceeded timeoutMs (${opts.timeoutMs}) during initial navigation`,
        );
      }
      const nav = racedNav.value;
      ctx.steps.push({
        index: 0,
        thought: 'initial navigation',
        action: { type: 'goto', url: opts.startUrl },
        ...(nav.ok
          ? { observation: `navigated to ${opts.startUrl}` }
          : { error: nav.error }),
        startedAt: started,
        endedAt: Date.now(),
      });
      // A failed initial navigation is not fatal: the model may recover with
      // its own goto, and it will see the error in the prompt history.
    }

    return ok(ctx);
  };

  /** Release the session exactly once, then build the final result. */
  const finalize = async (
    ctx: RunContext,
    outcome: { ok: boolean; result?: unknown; error?: AwkError },
  ): Promise<WorkflowResult> => {
    if (ctx.ownsSession && !ctx.released) {
      ctx.released = true;
      try {
        await pool.release(ctx.session.id);
      } catch {
        // Pool release is best-effort; the result still stands.
      }
    }
    const result: WorkflowResult = {
      ok: outcome.ok,
      steps: ctx.steps,
      modelCalls: ctx.modelCalls,
      durationMs: Date.now() - ctx.startedAt,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    trace?.record({
      kind: 'observation',
      name: 'workflow.finished',
      data: {
        ok: result.ok,
        steps: result.steps.length,
        modelCalls: result.modelCalls,
        durationMs: result.durationMs,
        error: result.error?.code,
      },
    });
    return result;
  };

  const abortedError = (why: string): AwkError => ({
    code: 'WORKFLOW_ABORTED',
    message: why,
    retryable: false,
  });

  /**
   * Core loop. Yields events as it goes; `run()` drains it and keeps the final
   * result, so both entry points share exactly one implementation.
   */
  async function* loop(
    instruction: string,
    rawOpts: Partial<WorkflowOptions>,
  ): AsyncGenerator<WorkflowEvent, void, undefined> {
    let prepared: AwkResult<RunContext>;
    try {
      prepared = await prepare(instruction, rawOpts);
    } catch (thrown) {
      yield {
        type: 'error',
        error: {
          code: 'SCRIPT_ERROR',
          message: thrown instanceof Error ? thrown.message : String(thrown),
          retryable: false,
          cause: thrown,
        },
      };
      return;
    }
    if (!prepared.ok) {
      yield { type: 'error', error: prepared.error };
      return;
    }
    const ctx = prepared.value;
    const opts = ctx.opts;
    const stopError = (kind: 'aborted' | 'timeout', phase: string): AwkError =>
      kind === 'aborted'
        ? abortedError(`workflow aborted during ${phase}`)
        : {
            code: 'SCRIPT_TIMEOUT',
            message: `workflow exceeded timeoutMs (${opts.timeoutMs}) during ${phase}`,
            retryable: false,
          };

    yield { type: 'start', at: ctx.startedAt };
    trace?.record({
      kind: 'action',
      name: 'workflow.start',
      data: { instruction, startUrl: opts.startUrl },
    });

    let lastError: AwkError | undefined;

    try {
      for (;;) {
        // ---- stop conditions -------------------------------------------
        if (opts.signal?.aborted) {
          const error = abortedError('workflow aborted by signal');
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }
        if (Date.now() >= ctx.deadline) {
          const error: AwkError = {
            code: 'SCRIPT_TIMEOUT',
            message: `workflow exceeded timeoutMs (${opts.timeoutMs})`,
            retryable: false,
          };
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }
        if (ctx.steps.length >= opts.maxSteps) {
          const error: AwkError = {
            code: 'SCRIPT_TIMEOUT',
            message: `workflow exceeded maxSteps (${opts.maxSteps})`,
            retryable: false,
          };
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }

        const stepIndex = ctx.steps.length;
        const racedSnapshot = await waitWithStop(
          safeSnapshot(ctx.session, opts.snapshotMaxChars),
          opts.signal,
          ctx.deadline,
        );
        if (racedSnapshot.kind !== 'value') {
          if (racedSnapshot.kind === 'rejected') throw racedSnapshot.error;
          const error = stopError(racedSnapshot.kind, 'snapshot');
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }
        const snapshot = racedSnapshot.value;
        const prompt = buildWorkflowPrompt({
          instruction,
          snapshot,
          history: ctx.steps,
          stepIndex,
          maxSteps: opts.maxSteps,
          ...(opts.startUrl ? { startUrl: opts.startUrl } : {}),
          ...(lastError ? { lastError: `${lastError.code}: ${lastError.message}` } : {}),
        });

        // ---- model call --------------------------------------------------
        const modelStarted = Date.now();
        ctx.modelCalls++;
        const racedModel = await waitWithStop(
          provider.complete({
            system: WORKFLOW_SYSTEM_PROMPT,
            prompt,
            schema: WORKFLOW_ACTION_JSON_SCHEMA,
            ...(opts.signal ? { signal: opts.signal } : {}),
          }),
          opts.signal,
          ctx.deadline,
        );
        if (racedModel.kind !== 'value') {
          if (racedModel.kind === 'rejected') throw racedModel.error;
          const error = stopError(racedModel.kind, 'model call');
          trace?.record({
            kind: 'model',
            name: 'model.error',
            data: { code: error.code, message: error.message },
            durationMs: Date.now() - modelStarted,
          });
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }
        const response = racedModel.value;

        if (!response.ok) {
          const error =
            opts.signal?.aborted || response.error.code === 'CANCELLED'
              ? abortedError('workflow aborted during model call')
              : response.error;
          trace?.record({
            kind: 'model',
            name: 'model.error',
            data: { code: error.code, message: error.message },
            durationMs: Date.now() - modelStarted,
          });
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }

        yield { type: 'model', response: response.value };
        trace?.record({
          kind: 'model',
          name: 'model.response',
          data: { text: response.value.text.slice(0, 1_000), usage: response.value.usage },
          durationMs: Date.now() - modelStarted,
        });

        // The race returns a value only if it arrived before the stop condition;
        // re-check so a signal aborted in the same turn still wins.
        if (opts.signal?.aborted) {
          const error = abortedError('workflow aborted during model call');
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }
        if (Date.now() >= ctx.deadline) {
          const error = stopError('timeout', 'model call');
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }

        // ---- validate ----------------------------------------------------
        const decision = parseModelResponse(response.value);
        if (!decision.ok) {
          lastError = {
            code: 'MODEL_ERROR',
            message: decision.error,
            retryable: false,
            details: { raw: response.value.text.slice(0, 500) },
          };
          // A malformed reply costs a step but the loop continues: the model
          // sees its own error next turn and usually recovers.
          const step: WorkflowStep = {
            index: stepIndex,
            action: { type: 'fail', reason: decision.error },
            error: lastError,
            startedAt: modelStarted,
            endedAt: Date.now(),
          };
          ctx.steps.push(step);
          yield { type: 'step', step };
          continue;
        }

        const action = toWorkflowAction(decision.decision);
        const thought = decision.decision.thought;

        // ---- execute -----------------------------------------------------
        const stepStarted = Date.now();
        const racedOutcome = await waitWithStop(
          executeAction(action, {
            session: ctx.session,
            healer,
            selfHealing: opts.selfHealing,
            snapshotMaxChars: opts.snapshotMaxChars,
            ...(opts.signal ? { signal: opts.signal } : {}),
            onHealed: ({ original, used, candidates }) => {
              trace?.record({
                kind: 'action',
                name: 'selector.healed',
                data: { original, used, candidates },
              });
            },
            onHealingExhausted: ({ selector, candidates, error }) => {
              trace?.record({
                kind: 'error',
                name: 'selector.healing_exhausted',
                data: { selector, candidates, error: error.code },
              });
            },
          }),
          opts.signal,
          ctx.deadline,
        );
        if (racedOutcome.kind !== 'value') {
          if (racedOutcome.kind === 'rejected') throw racedOutcome.error;
          const error = stopError(racedOutcome.kind, 'action');
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }
        let outcome = racedOutcome.value;

        // ---- expert-tier escalation (exactly one retry) -------------------
        let escalated = false;
        if (!outcome.ok && shouldEscalate(opts, action, outcome.error)) {
          if (await exposeExpert(ctx.session)) {
            escalated = true;
            trace?.record({
              kind: 'observation',
              name: 'expert.escalated',
              data: { action: action.type, selector: selectorOf(action) },
            });
            const racedRetry = await waitWithStop(
              executeAction(action, {
                session: ctx.session,
                healer,
                selfHealing: opts.selfHealing,
                snapshotMaxChars: opts.snapshotMaxChars,
                ...(opts.signal ? { signal: opts.signal } : {}),
              }),
              opts.signal,
              ctx.deadline,
            );
            if (racedRetry.kind !== 'value') {
              if (racedRetry.kind === 'rejected') throw racedRetry.error;
              const error = stopError(racedRetry.kind, 'expert retry');
              yield { type: 'error', error };
              await finalize(ctx, { ok: false, error });
              return;
            }
            const retry = racedRetry.value;
            outcome = retry.ok
              ? { ...retry, observation: `${retry.observation} (after expert escalation)` }
              : { ...retry, observation: `${retry.observation} (expert escalation failed)` };
          }
        }

        const step: WorkflowStep = {
          index: stepIndex,
          ...(thought ? { thought } : {}),
          action,
          observation: outcome.observation,
          ...(outcome.ok ? {} : { error: outcome.error ?? fallbackStepError(action) }),
          startedAt: stepStarted,
          endedAt: Date.now(),
        };
        ctx.steps.push(step);
        trace?.record({
          kind: outcome.ok ? 'action' : 'error',
          name: `workflow.step.${action.type}`,
          data: { observation: outcome.observation.slice(0, 500), escalated },
          durationMs: step.endedAt - step.startedAt,
        });
        yield { type: 'step', step };

        // An abort that arrived while the action was completing wins over a
        // terminal finish/fail: an aborted workflow must end with an error event
        // (and run() must not report success for it).
        if (opts.signal?.aborted) {
          const error = abortedError('workflow aborted after step');
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }

        // ---- terminal actions ---------------------------------------------
        if (action.type === 'finish' && outcome.ok) {
          const value =
            action.result !== undefined
              ? action.result
              : outcome.value !== undefined
                ? outcome.value
                : undefined;
          const finalized = await finalize(ctx, {
            ok: true,
            ...(value !== undefined ? { result: value } : {}),
          });
          yield { type: 'done', result: finalized };
          return;
        }

        if (action.type === 'fail') {
          const error =
            outcome.error ??
            ({ code: 'SCRIPT_ERROR', message: action.reason, retryable: false } satisfies AwkError);
          yield { type: 'error', error };
          await finalize(ctx, { ok: false, error });
          return;
        }

        lastError = outcome.ok ? undefined : outcome.error;
      }
    } catch (thrown) {
      const error: AwkError = {
        code: opts.signal?.aborted ? 'WORKFLOW_ABORTED' : 'SCRIPT_ERROR',
        message: thrown instanceof Error ? thrown.message : String(thrown),
        retryable: false,
        cause: thrown,
      };
      yield { type: 'error', error };
      await finalize(ctx, { ok: false, error });
    } finally {
      if (ctx.ownsSession && !ctx.released) {
        ctx.released = true;
        await pool.release(ctx.session.id).catch(() => undefined);
      }
    }
  }

  return {
    async run(instruction: string, opts: Partial<WorkflowOptions> = {}): Promise<AwkResult<WorkflowResult>> {
      let result: WorkflowResult | undefined;
      let error: AwkError | undefined;
      try {
        for await (const event of loop(instruction, opts)) {
          if (event.type === 'done') result = event.result;
          else if (event.type === 'error') error = event.error;
        }
      } catch (thrown) {
        return err('SCRIPT_ERROR', thrown instanceof Error ? thrown.message : String(thrown), {
          cause: thrown,
        });
      }
      if (result) {
        return result.ok
          ? ok(result)
          : err(result.error?.code ?? 'SCRIPT_ERROR', result.error?.message ?? 'workflow failed', {
              retryable: result.error?.retryable ?? false,
              ...(result.error?.retryAfterMs !== undefined
                ? { retryAfterMs: result.error.retryAfterMs }
                : {}),
              ...(result.error?.details ? { details: result.error.details } : {}),
              ...(result.error?.cause !== undefined ? { cause: result.error.cause } : {}),
            });
      }
      return err(error?.code ?? 'SCRIPT_ERROR', error?.message ?? 'workflow produced no result', {
        retryable: error?.retryable ?? false,
        ...(error?.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        ...(error?.details ? { details: error.details } : {}),
        ...(error?.cause !== undefined ? { cause: error.cause } : {}),
      });
    },

    runStream(instruction: string, opts: Partial<WorkflowOptions> = {}): AsyncIterable<WorkflowEvent> {
      return loop(instruction, opts);
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ParsedDecision = NonNullable<ReturnType<typeof parseDecision>['decision']>;

function parseModelResponse(
  response: ModelResponse,
): { ok: true; decision: ParsedDecision } | { ok: false; error: string } {
  if (response.json !== undefined) {
    const fromJson = parseDecision(response.json);
    if (fromJson.ok && fromJson.decision) return { ok: true, decision: fromJson.decision };
  }
  const fromText = parseDecision(response.text);
  if (fromText.ok && fromText.decision) return { ok: true, decision: fromText.decision };
  return { ok: false, error: fromText.error ?? 'unparseable model response' };
}

function selectorOf(action: { type: string; selector?: string }): string | undefined {
  return action.selector;
}

const SELECTOR_BEARING = new Set(['click', 'fill', 'extract', 'wait']);

function shouldEscalate(
  opts: WorkflowOptions,
  action: { type: string },
  error: AwkError | undefined,
): boolean {
  if (!opts.exposeExpertOnFailure) return false;
  if (!error) return false;
  if (!SELECTOR_BEARING.has(action.type)) return false;
  return error.code === 'SELECTOR_NOT_FOUND' || error.code === 'TIMEOUT';
}

async function exposeExpert(session: ScriptSession): Promise<boolean> {
  if (session.expertExposed) return false;
  if (!isExpertExposable(session)) return false;
  session.exposeExpert('self-healing exhausted; escalating to expert tier');
  return true;
}

function fallbackStepError(action: { type: string }): AwkError {
  return {
    code: 'SCRIPT_ERROR',
    message: `action ${action.type} failed`,
    retryable: false,
  };
}

/** Re-exported so callers can render a snapshot summary consistently. */
export { renderSnapshot };
