/**
 * The model-facing action schema.
 *
 * The engine asks the model for a single JSON object per step. We validate with
 * zod (a runtime guard, not a TypeScript assertion) because model output is
 * untrusted: a malformed action must become a `MODEL_ERROR` step, never a
 * crash or an arbitrary code path.
 */

import { z } from 'zod';
import type { JSONSchema, WorkflowAction } from '../types.js';

export const workflowActionSchema = z.union([
  z.object({ type: z.literal('goto'), url: z.string().min(1) }),
  z.object({ type: z.literal('click'), selector: z.string().min(1) }),
  z.object({ type: z.literal('fill'), selector: z.string().min(1), value: z.string() }),
  z.object({ type: z.literal('press'), key: z.string().min(1) }),
  z.object({
    type: z.literal('scroll'),
    to: z.union([z.literal('top'), z.literal('bottom'), z.number()]).optional(),
  }),
  z.object({
    type: z.literal('wait'),
    selector: z.string().optional(),
    ms: z.number().nonnegative().optional(),
  }),
  z.object({ type: z.literal('extract'), selector: z.string().optional() }),
  z.object({ type: z.literal('evaluate'), script: z.string().min(1) }),
  z.object({
    type: z.literal('cdp'),
    domain: z.string().min(1),
    method: z.string().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal('finish'),
    result: z.unknown().optional(),
    reason: z.string().min(1),
  }),
  z.object({ type: z.literal('fail'), reason: z.string().min(1) }),
]);

/** A step envelope: the action plus the model's chain-of-thought. */
export const workflowDecisionSchema = z.object({
  thought: z.string().optional(),
  action: workflowActionSchema,
});

export type WorkflowDecision = z.infer<typeof workflowDecisionSchema>;

/** JSON Schema handed to the model (kept in sync with the zod schema by hand). */
export const WORKFLOW_ACTION_JSON_SCHEMA: JSONSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    thought: { type: 'string', description: 'One sentence of reasoning for this step.' },
    action: {
      type: 'object',
      required: ['type'],
      properties: {
        type: {
          type: 'string',
          enum: [
            'goto',
            'click',
            'fill',
            'press',
            'scroll',
            'wait',
            'extract',
            'evaluate',
            'cdp',
            'finish',
            'fail',
          ],
        },
        url: { type: 'string' },
        selector: { type: 'string' },
        value: { type: 'string' },
        key: { type: 'string' },
        to: { anyOf: [{ type: 'string', enum: ['top', 'bottom'] }, { type: 'number' }] },
        ms: { type: 'number' },
        script: { type: 'string' },
        domain: { type: 'string' },
        method: { type: 'string' },
        params: { type: 'object' },
        result: {},
        reason: { type: 'string' },
      },
    },
  },
};

export interface ParseDecisionResult {
  ok: boolean;
  decision?: WorkflowDecision;
  error?: string;
}

/**
 * Parse a model reply into a decision. Tolerates markdown fences and leading
 * prose, because smaller models rarely honour "JSON only".
 */
export function parseDecision(raw: string | unknown): ParseDecisionResult {
  const candidate = typeof raw === 'string' ? extractJson(raw) : raw;
  if (candidate === undefined) {
    return { ok: false, error: 'model response did not contain a JSON object' };
  }
  const parsed = workflowDecisionSchema.safeParse(normalizeDecisionShape(candidate));
  if (!parsed.success) {
    return { ok: false, error: formatZodIssues(parsed.error) };
  }
  return { ok: true, decision: parsed.data as WorkflowDecision };
}

/** Models sometimes emit the action fields at the top level. Reshape those. */
function normalizeDecisionShape(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  if (obj['action'] && typeof obj['action'] === 'object') return obj;
  if (typeof obj['type'] === 'string') {
    const { thought, ...action } = obj;
    return thought === undefined ? { action } : { thought, action };
  }
  return obj;
}

/** Extract the first balanced JSON object from a possibly chatty string. */
export function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // Fast path: pure JSON.
  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;

  // Strip a fenced block, then scan for a balanced object.
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    const inner = tryParse(fenced[1].trim());
    if (inner !== undefined) return inner;
  }

  const start = trimmed.indexOf('{');
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return tryParse(trimmed.slice(start, i + 1));
      }
    }
  }
  return undefined;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length ? issue.path.join('.') : '(root)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

/** Narrow a validated decision into the public `WorkflowAction` union. */
export function toWorkflowAction(decision: WorkflowDecision): WorkflowAction {
  return decision.action as WorkflowAction;
}
