/**
 * Prompt construction for the workflow engine.
 *
 * The model sees a compact, structured page state rather than raw HTML: URL,
 * title, the visible text (bounded by `snapshotMaxChars`), and the list of
 * interactive elements with stable selectors. That keeps token usage
 * predictable and gives the model exactly the handles the executor can use.
 */

import type {
  InteractiveElement,
  PageSnapshot,
  WorkflowAction,
  WorkflowStep,
} from '../types.js';

export const WORKFLOW_SYSTEM_PROMPT = `You are a browser automation agent controlling a real web browser.

At every turn you receive the current page state and must respond with ONE JSON object:
{"thought": "<one short sentence>", "action": {"type": "...", ...}}

Available actions:
- {"type":"goto","url":"https://..."}
- {"type":"click","selector":"CSS selector from the interactive list"}
- {"type":"fill","selector":"CSS selector","value":"text to type"}
- {"type":"press","key":"Enter"}
- {"type":"scroll","to":"top"|"bottom"|number}
- {"type":"wait","selector":"optional CSS selector","ms":500}
- {"type":"extract","selector":"optional CSS selector"}
- {"type":"evaluate","script":"() => document.title"}
- {"type":"cdp","domain":"Network","method":"enable","params":{}}
- {"type":"finish","reason":"why the task is done","result":<any>}
- {"type":"fail","reason":"why the task cannot be completed"}

Rules:
1. Reply with JSON only — no prose, no markdown fences.
2. Prefer selectors copied verbatim from the interactive element list.
3. Call "finish" as soon as the instruction is satisfied; put the answer in "result".
4. Call "fail" only when the task is genuinely impossible.
5. Do not repeat an action that just failed; try an alternative selector or approach.`;

export interface PromptState {
  instruction: string;
  snapshot: PageSnapshot | undefined;
  history: WorkflowStep[];
  stepIndex: number;
  maxSteps: number;
  startUrl?: string;
  lastError?: string;
}

/** Render the per-step user prompt. */
export function buildWorkflowPrompt(state: PromptState): string {
  const parts: string[] = [];

  parts.push(`TASK: ${state.instruction}`);
  parts.push(`STEP: ${state.stepIndex + 1} of ${state.maxSteps}`);
  if (state.startUrl) parts.push(`START URL: ${state.startUrl}`);

  parts.push('');
  parts.push('CURRENT PAGE:');
  parts.push(renderSnapshot(state.snapshot));

  if (state.history.length > 0) {
    parts.push('');
    parts.push('PREVIOUS ACTIONS (most recent last):');
    parts.push(renderHistory(state.history));
  }

  if (state.lastError) {
    parts.push('');
    parts.push(`LAST ERROR: ${state.lastError}`);
  }

  parts.push('');
  parts.push('Respond with the next JSON action.');
  return parts.join('\n');
}

export function renderSnapshot(snapshot: PageSnapshot | undefined): string {
  if (!snapshot) {
    return '(no page loaded yet — use {"type":"goto","url":"..."} first)';
  }
  const lines: string[] = [];
  lines.push(`url: ${snapshot.url || '(blank)'}`);
  lines.push(`title: ${snapshot.title || '(none)'}`);

  if (snapshot.text) {
    lines.push('visible text:');
    lines.push(snapshot.text);
  } else {
    lines.push('visible text: (empty)');
  }

  if (snapshot.interactive.length > 0) {
    lines.push(`interactive elements (${snapshot.interactive.length}):`);
    for (const element of snapshot.interactive) {
      lines.push(`- ${renderElement(element)}`);
    }
  } else {
    lines.push('interactive elements: (none detected)');
  }

  if (snapshot.consoleErrors.length > 0) {
    lines.push(`console errors: ${snapshot.consoleErrors.slice(0, 5).join(' | ')}`);
  }
  if (snapshot.networkFailures.length > 0) {
    const failures = snapshot.networkFailures
      .slice(0, 5)
      .map((f) => (f.status ? `${f.status} ${f.url}` : `${f.error ?? 'failed'} ${f.url}`));
    lines.push(`network failures: ${failures.join(' | ')}`);
  }
  return lines.join('\n');
}

function renderElement(element: InteractiveElement): string {
  const role = element.role || 'element';
  const name = truncateInline(element.name, 80) || '(unnamed)';
  const value = element.value ? ` value="${truncateInline(element.value, 60)}"` : '';
  return `role=${role} name="${name}"${value} selector="${element.selector}"`;
}

export function renderHistory(history: WorkflowStep[]): string {
  const recent = history.slice(-6);
  return recent
    .map((step) => {
      const action = renderAction(step.action);
      const outcome = step.error
        ? `ERROR ${step.error.code}: ${step.error.message}`
        : step.observation
          ? `-> ${truncateInline(step.observation, 300)}`
          : '-> ok';
      const thought = step.thought ? ` (${truncateInline(step.thought, 120)})` : '';
      return `#${step.index + 1}${thought} ${action} ${outcome}`;
    })
    .join('\n');
}

export function renderAction(action: WorkflowAction): string {
  switch (action.type) {
    case 'goto':
      return `goto ${action.url}`;
    case 'click':
      return `click ${action.selector}`;
    case 'fill':
      return `fill ${action.selector} = ${JSON.stringify(truncateInline(action.value, 60))}`;
    case 'press':
      return `press ${action.key}`;
    case 'scroll':
      return `scroll ${action.to ?? 'bottom'}`;
    case 'wait':
      return `wait ${action.selector ?? ''} ${action.ms ?? ''}`.trim();
    case 'extract':
      return `extract ${action.selector ?? '(page text)'}`;
    case 'evaluate':
      return `evaluate ${truncateInline(action.script, 100)}`;
    case 'cdp':
      return `cdp ${action.domain}.${action.method}`;
    case 'finish':
      return `finish (${action.reason})`;
    case 'fail':
      return `fail (${action.reason})`;
    default:
      return JSON.stringify(action);
  }
}

function truncateInline(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}
