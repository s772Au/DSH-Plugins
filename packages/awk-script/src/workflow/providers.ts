/**
 * Model providers.
 *
 * - `createOpenAICompatProvider` — any OpenAI-compatible `/chat/completions`
 *   endpoint (OpenAI, DeepSeek, Ollama, vLLM, LM Studio, …). `fetch` is
 *   injectable so tests never touch the network (CONTRACT.md §1.7).
 * - `createSelfProvider` — a "same-prefix clone" of the current agent model:
 *   identical base URL/model, different call site. Useful when the browser
 *   agent should reason with the same weights the parent agent uses.
 * - `createScriptedProvider` — offline, deterministic provider for unit tests
 *   (CONTRACT.md §7 requirement 3).
 */

import { err, ok, toAwkError } from '@awk/core';
import type { AwkResult } from '@awk/core';
import type {
  JSONSchema,
  ModelProvider,
  ModelRequest,
  ModelResponse,
} from '../types.js';
import { extractJson } from './action-schema.js';

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export interface OpenAICompatOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  timeoutMs?: number;
  /** Injectable transport (tests). Defaults to global `fetch`. */
  fetch?: FetchLike;
  /** Extra headers (e.g. custom auth). */
  headers?: Record<string, string>;
  /** Inject the JSON schema as `response_format` where supported. */
  useJsonResponseFormat?: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export function createOpenAICompatProvider(opts: OpenAICompatOptions): ModelProvider {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const endpoint = /\/chat\/completions$/.test(baseUrl)
    ? baseUrl
    : `${baseUrl}/chat/completions`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const name = `openai-compat:${opts.model}`;

  return {
    name,
    async complete(req: ModelRequest): Promise<AwkResult<ModelResponse>> {
      if (req.signal?.aborted) {
        return err('CANCELLED', 'model request aborted before send');
      }

      const body: Record<string, unknown> = {
        model: opts.model,
        messages: [
          ...(req.system ? [{ role: 'system', content: req.system }] : []),
          { role: 'user', content: req.prompt },
        ],
        temperature: opts.temperature ?? 0.2,
      };
      if (req.schema && opts.useJsonResponseFormat !== false) {
        body['response_format'] = { type: 'json_object' };
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const onAbort = (): void => controller.abort();
      req.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike | undefined);
        if (!fetchImpl) {
          return err('NOT_IMPLEMENTED', 'no fetch implementation available');
        }
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
            ...opts.headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!response.ok) {
          const text = await safeText(response);
          return err('MODEL_ERROR', `model endpoint returned ${response.status}`, {
            retryable: response.status === 429 || response.status >= 500,
            retryAfterMs: response.status === 429 ? 2_000 : undefined,
            details: {
              status: response.status,
              statusText: response.statusText,
              body: text.slice(0, 500),
              endpoint,
              model: opts.model,
            },
          });
        }

        const payload = (await response.json()) as OpenAICompatResponse;
        return parseChatCompletion(payload);
      } catch (thrown) {
        const awk = toAwkError(thrown, 'MODEL_ERROR');
        // The provider's own timeout abort used to be reported as the caller's
        // CANCELLED (which the workflow mapped to WORKFLOW_ABORTED). A timeout is
        // a retryable TIMEOUT; only an aborted caller signal is CANCELLED.
        if (req.signal?.aborted) {
          return {
            ok: false,
            error: { code: 'CANCELLED', message: 'model request aborted', retryable: false },
          };
        }
        if (timedOut) {
          return {
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: `model request timed out after ${timeoutMs}ms`,
              retryable: true,
              details: { endpoint, timeoutMs },
            },
          };
        }
        return {
          ok: false,
          error: { ...awk, code: 'MODEL_ERROR', details: { ...awk.details, endpoint } },
        };
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

/**
 * Same-prefix clone: identical routing/credentials as the parent agent, but an
 * independent provider instance (its own call counter/telemetry in future).
 */
export function createSelfProvider(opts: {
  baseUrl: string;
  model: string;
  apiKey?: string;
}): ModelProvider {
  const inner = createOpenAICompatProvider({
    baseUrl: opts.baseUrl,
    model: opts.model,
    apiKey: opts.apiKey,
  });
  return {
    name: `self:${opts.model}`,
    complete: (req) => inner.complete(req),
  };
}

// ---------------------------------------------------------------------------
// Scripted provider (offline tests)
// ---------------------------------------------------------------------------

export interface ScriptedStep {
  /** Case-insensitive substring of the prompt that selects this step. */
  match?: string;
  response: string | object;
}

export interface ScriptedProviderOptions {
  /** Name reported by the provider. */
  name?: string;
  /** Fallback response once every scripted step was consumed. */
  fallback?: string | object;
}

export interface ScriptedProvider extends ModelProvider {
  /** How many times `complete` was called. */
  readonly calls: number;
  /** Prompts received, in order (handy for assertions). */
  prompts(): string[];
  /** Reset the sequential cursor and counters. */
  reset(): void;
}

export function createScriptedProvider(
  steps: ScriptedStep[],
  options: ScriptedProviderOptions = {},
): ScriptedProvider {
  let cursor = 0;
  let calls = 0;
  const prompts: string[] = [];

  return {
    name: options.name ?? 'scripted',
    get calls() {
      return calls;
    },
    prompts: () => [...prompts],
    reset() {
      cursor = 0;
      calls = 0;
      prompts.length = 0;
    },
    async complete(req: ModelRequest): Promise<AwkResult<ModelResponse>> {
      if (req.signal?.aborted) {
        return err('CANCELLED', 'scripted model request aborted');
      }
      calls++;
      prompts.push(req.prompt);

      const step = selectStep(steps, req.prompt, cursor);
      if (!step) {
        if (options.fallback !== undefined) {
          return ok(toModelResponse(options.fallback));
        }
        return err('MODEL_ERROR', 'scripted provider ran out of responses', {
          details: { calls, steps: steps.length, prompt: req.prompt.slice(0, 200) },
        });
      }
      cursor = step.nextCursor;
      return ok(toModelResponse(step.step.response));
    },
  };
}

interface SelectedStep {
  step: ScriptedStep;
  nextCursor: number;
}

/**
 * Selection rule:
 * 1. the first step *at or after the cursor* whose `match` appears in the
 *    prompt (case-insensitive);
 * 2. otherwise the next *unconditional* step at/after the cursor (so a script
 *    can mix conditional and positional entries and still play in order);
 * 3. otherwise undefined.
 *
 * Searching forward from a cursor (instead of from index 0) is what makes a
 * scripted conversation advance: every prompt contains the full action history,
 * so earlier matches are still present later on and must not replay.
 *
 * A conditional step whose `match` never fired is not used positionally — that
 * is what makes `match` a real guard rather than a hint.
 */
function selectStep(
  steps: ScriptedStep[],
  prompt: string,
  cursor: number,
): SelectedStep | undefined {
  const haystack = prompt.toLowerCase();

  for (let i = cursor; i < steps.length; i++) {
    const step = steps[i];
    if (!step?.match) continue;
    if (haystack.includes(step.match.toLowerCase())) {
      return { step, nextCursor: i + 1 };
    }
  }

  for (let i = cursor; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    if (!step.match) return { step, nextCursor: i + 1 };
  }
  return undefined;
}

function toModelResponse(response: string | object): ModelResponse {
  if (typeof response === 'string') {
    return { text: response, json: extractJson(response) };
  }
  return { text: JSON.stringify(response), json: response };
}

interface OpenAICompatResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; type?: string };
}

function parseChatCompletion(payload: OpenAICompatResponse): AwkResult<ModelResponse> {
  if (payload.error) {
    return err('MODEL_ERROR', payload.error.message ?? 'model returned an error', {
      details: { type: payload.error.type },
    });
  }
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    return err('MODEL_ERROR', 'model response had no message content', {
      details: { keys: Object.keys(payload) },
    });
  }
  return ok({
    text: content,
    json: extractJson(content),
    usage:
      payload.usage?.prompt_tokens !== undefined || payload.usage?.completion_tokens !== undefined
        ? {
            inputTokens: payload.usage?.prompt_tokens ?? 0,
            outputTokens: payload.usage?.completion_tokens ?? 0,
          }
        : undefined,
  });
}

async function safeText(response: { text(): Promise<string> }): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

/** Re-exported for tests that build their own providers. */
export type { JSONSchema };
