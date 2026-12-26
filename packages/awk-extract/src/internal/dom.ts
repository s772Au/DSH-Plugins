/**
 * @awk/extract — 内部: DOM 工具。
 *
 * Node 端用 linkedom 的 parseHTML（无需 jsdom）；浏览器端复用原生 document。
 * 所有函数均为纯函数式，不修改全局状态。
 */

import { parseHTML } from 'linkedom';
import { collapseWhitespace } from '@awk/core';

import { NOISE_SELECTORS } from '../types.js';

/** 极简 DOM 结构类型 — 同时覆盖 linkedom 与浏览器元素 */
export interface DomElement {
  tagName?: string;
  nodeName?: string;
  nodeType?: number;
  textContent?: string | null;
  innerHTML?: string;
  outerHTML?: string;
  children?: ArrayLike<DomElement>;
  childNodes?: ArrayLike<DomElement>;
  parentNode?: DomElement | null;
  remove?: () => void;
  cloneNode?: (deep?: boolean) => DomElement;
  getAttribute?: (name: string) => string | null;
  setAttribute?: (name: string, value: string) => void;
  hasAttribute?: (name: string) => boolean;
  querySelectorAll?: (sel: string) => ArrayLike<DomElement>;
  querySelector?: (sel: string) => DomElement | null;
  matches?: (sel: string) => boolean;
}

export interface DomDocument extends DomElement {
  title?: string;
  documentElement?: DomElement | null;
  body?: DomElement | null;
  head?: DomElement | null;
  createElement?: (tag: string) => DomElement;
  querySelectorAll: (sel: string) => ArrayLike<DomElement>;
  querySelector: (sel: string) => DomElement | null;
}

export type DocumentSource = 'browser' | 'linkedom';

export interface ParsedDocument {
  document: DomDocument;
  source: DocumentSource;
}

/** 运行时是否有原生 DOM (浏览器 / happy-dom 等) */
export function hasNativeDocument(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as { document?: unknown }).document === 'object' &&
    (globalThis as { document?: unknown }).document !== null
  );
}

/**
 * 解析 HTML 到 DOM。
 * `preferNative` 为 true 时优先使用原生 document (浏览器端)，否则用 linkedom。
 */
export function parseDocument(html: string, preferNative?: boolean): ParsedDocument {
  if (preferNative !== false && hasNativeDocument()) {
    const native = (globalThis as { document: DomDocument }).document;
    return { document: native, source: 'browser' };
  }
  const parsed = parseHTML(html) as unknown as { document: DomDocument };
  // A `text/html` body that contains no elements — plain text served by a
  // misconfigured origin, an empty 200, a proxy answering with a bare string —
  // parses into a document whose `documentElement` is null. Everything
  // downstream assumes a document element: linkedom's own `body`/`head` getters,
  // our metadata and noise passes, and `@mozilla/readability`'s `parse()`, which
  // dereferences `documentElement.firstElementChild` and throws. Wrapping the
  // text in a minimal shell keeps that content readable and gives every consumer
  // the shape it requires, instead of failing with an internal TypeError.
  if (parsed.document?.documentElement == null) {
    const wrapped = parseHTML(
      `<html><body>${escapeHtmlText(html)}</body></html>`,
    ) as unknown as { document: DomDocument };
    return { document: wrapped.document, source: 'linkedom' };
  }
  return { document: parsed.document, source: 'linkedom' };
}

/** Escape text so it can be embedded as the body of a minimal HTML shell. */
function escapeHtmlText(text: string): string {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Serialize a whole document back to HTML.
 *
 * `documentElement.innerHTML` is NOT usable as a document payload: it begins
 * with `<head>` and omits the `<html>`/`<body>` wrappers, so re-parsing it
 * leaves `document.body` empty. Prefer `document.toString()` when available.
 */
export function serializeDocument(document: DomDocument, fallback: string): string {
  try {
    const asString = (document as unknown as { toString?: () => string }).toString;
    if (typeof asString === 'function') {
      const out = asString.call(document);
      if (typeof out === 'string' && out.trim().length > 0) return out;
    }
    const root = document.documentElement as unknown as { outerHTML?: string } | undefined;
    if (root && typeof root.outerHTML === 'string' && root.outerHTML.length > 0) {
      return `<!doctype html>${root.outerHTML}`;
    }
    const bodyHtml = document.body?.innerHTML ?? '';
    const headHtml = document.head?.innerHTML ?? '';
    if (bodyHtml || headHtml) {
      return `<!doctype html><html><head>${headHtml}</head><body>${bodyHtml}</body></html>`;
    }
  } catch {
    /* fall through */
  }
  return fallback;
}

/** 标签名 (小写)，无 tagName 时回退 nodeName */
export function tagNameOf(node: DomElement | null | undefined): string {
  if (!node) return '';
  const raw = node.tagName ?? node.nodeName ?? '';
  return String(raw).toLowerCase();
}

/** 节点文本 */
export function textOf(node: DomElement | null | undefined): string {
  if (!node) return '';
  return node.textContent ?? '';
}

/** 折叠空白的文本 */
export function cleanText(node: DomElement | null | undefined): string {
  return collapseWhitespace(textOf(node));
}

/** 子元素列表 */
export function elementChildren(node: DomElement | null | undefined): DomElement[] {
  if (!node) return [];
  const list = node.children;
  if (!list) return [];
  const out: DomElement[] = [];
  const len = typeof list.length === 'number' ? list.length : 0;
  for (let i = 0; i < len; i += 1) {
    const child = list[i];
    if (child) out.push(child);
  }
  return out;
}

/** 查询单个元素 (容错: 选择器不支持时返回 null) */
export function queryOne(
  root: DomElement | null | undefined,
  selector: string
): DomElement | null {
  if (!root?.querySelector) return null;
  try {
    return root.querySelector(selector) ?? null;
  } catch {
    return null;
  }
}

/** 查询全部元素 (容错: 选择器不支持时返回 []) */
export function queryAll(
  root: DomElement | null | undefined,
  selector: string
): DomElement[] {
  if (!root?.querySelectorAll) return [];
  try {
    const list = root.querySelectorAll(selector);
    const out: DomElement[] = [];
    const len = typeof list.length === 'number' ? list.length : 0;
    for (let i = 0; i < len; i += 1) {
      const node = list[i];
      if (node) out.push(node);
    }
    return out;
  } catch {
    return [];
  }
}

/** 属性读取 (容错) */
export function attr(node: DomElement | null | undefined, name: string): string {
  if (!node?.getAttribute) return '';
  try {
    return node.getAttribute(name) ?? '';
  } catch {
    return '';
  }
}

/** DOM 节点总数 (粗略) */
export function countNodes(root: DomElement | null | undefined): number {
  return queryAll(root, '*').length;
}

/** 块级元素标签集合 */
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'li',
  'td',
  'th',
  'blockquote',
  'pre',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'figcaption',
  'dd',
  'dt',
]);

/** 嵌套容器标签: 其文本会被单独计为其它候选，不在父级重复累计 */
const NESTED_CONTAINER_TAGS = new Set([
  'div',
  'section',
  'article',
  'main',
  'aside',
  'nav',
  'header',
  'footer',
  'form',
  'table',
  'ul',
  'ol',
  'figure',
  'details',
  'blockquote',
  'pre',
]);

/**
 * 计算"自有文本"长度: 统计本节点内不属于**嵌套容器**的文本。
 *
 * 用于挑选最大文本块: 纯包裹容器 (如 `<article><div><p>..`) 的自有文本为 0，
 * 会被单独处理；而真正承载段落的容器能得到准确长度。
 * 叶块 (p/li/td/h1...) 内的行内元素文本会被完整计入。
 */
export function ownTextLength(node: DomElement): number {
  let total = 0;
  const walk = (n: DomElement, isRoot: boolean): void => {
    const tag = tagNameOf(n);
    if (!isRoot && NESTED_CONTAINER_TAGS.has(tag)) return;
    const children = elementChildren(n);
    if (children.length === 0) {
      total += cleanText(n).length;
      return;
    }
    for (const child of children) walk(child, false);
  };
  walk(node, true);
  return total;
}

/**
 * 候选容器文本长度:
 *   - 自有文本 > 0 → 用它 (精确, 避免父级虚高)
 *   - 纯包裹容器 (自有文本 0) → 用整块文本 (article 常常是纯包裹)
 */
export function candidateTextLength(node: DomElement): number {
  const own = ownTextLength(node);
  return own > 0 ? own : cleanText(node).length;
}

/** 链接文本占比 (0-1) */
export function linkDensity(node: DomElement): number {
  const total = cleanText(node).length;
  if (total === 0) return 0;
  let linkChars = 0;
  for (const a of queryAll(node, 'a')) linkChars += cleanText(a).length;
  return Math.min(1, linkChars / total);
}

/** 段落数 (<p> 且非空) */
export function paragraphCount(node: DomElement): number {
  let count = 0;
  for (const p of queryAll(node, 'p')) {
    if (cleanText(p).length >= 40) count += 1;
  }
  return count;
}

/**
 * Whether removing other nodes could change this selector's match result.
 *
 * Batched noise removal asks the engine once for the union of the selectors and
 * then replays deletions in (selector index, document order). That is equivalent
 * to querying selector-by-selector only when a node's match result cannot change
 * just because an earlier rule detached other nodes. Tag / class / id / attribute
 * selectors and descendant (` `) or child (`>`) combinators inspect only the
 * node's own attributes and its ancestors, which removals never alter for a node
 * still connected to the root. Pseudo-classes (`:first-child`, `:nth-child`,
 * `:has`, `:empty`, ...) and sibling combinators (`+`, `~`) can change when
 * siblings disappear, so those selectors are applied one at a time at their
 * original position. The scanner is deliberately conservative: anything it does
 * not understand is reported as unstable and keeps the historical behaviour.
 */
function isRemovalStableSelector(selector: unknown): boolean {
  if (typeof selector !== 'string') return false;
  let bracketDepth = 0;
  let quote = '';
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '/' && selector[i + 1] === '*') {
      const end = selector.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      continue;
    }
    if (bracketDepth > 0) continue;
    if (ch === ':' || ch === '+' || ch === '~') return false;
    if (ch === '|' && selector[i + 1] === '|') return false;
  }
  return true;
}

/** Remove one already-matched node (same remove / children.splice branches and counting as before) */
function stripMatchedNode(node: DomElement): boolean {
  try {
    if (node.parentNode && typeof node.remove === 'function') {
      node.remove();
      return true;
    }
    if (node.parentNode && Array.isArray(node.parentNode.children)) {
      // 极端回退: linkedom 的 remove 缺失时手动摘除
      const siblings = node.parentNode.children as unknown as DomElement[];
      const idx = siblings.indexOf(node);
      if (idx >= 0) {
        siblings.splice(idx, 1);
        return true;
      }
    }
  } catch {
    /* 忽略单个节点的移除失败 */
  }
  return false;
}

/** Historical selector-by-selector loop: query one selector, delete its snapshot, then continue */
function removeNoiseSequential(root: DomElement, selectors: readonly string[]): number {
  let removed = 0;
  for (const selector of selectors) {
    for (const node of queryAll(root, selector)) {
      if (node === root) continue;
      if (stripMatchedNode(node)) removed += 1;
    }
  }
  return removed;
}

/**
 * Remove a run of removal-stable selectors with one union query.
 *
 * 1. `querySelectorAll(selectors.join(','))` returns the union in document order.
 * 2. Each hit is mapped back to the earliest selector index via `node.matches`.
 * 3. Deletions run in (earliest index, document order) - the rule priority of
 *    the old loop.
 * 4. A node whose ancestor was removed by a STRICTLY earlier selector is skipped:
 *    the old per-selector query would no longer have seen it. Nested hits from
 *    the same selector snapshot are still removed and counted.
 *
 * Returns null before touching the DOM when equivalence cannot be guaranteed
 * (invalid selector making the union query throw, node without `matches`,
 * `matches` throwing or disagreeing with `querySelectorAll`), so the caller
 * falls back to the original sequential loop.
 */
function removeNoiseBatched(root: DomElement, selectors: readonly string[]): number | null {
  const query = root.querySelectorAll;
  if (typeof query !== 'function') return null;
  let nodes: DomElement[];
  try {
    const list = query.call(root, selectors.join(','));
    nodes = [];
    const len = typeof list.length === 'number' ? list.length : 0;
    for (let i = 0; i < len; i += 1) {
      const node = list[i];
      if (node) nodes.push(node);
    }
  } catch {
    return null;
  }

  const items: Array<{ node: DomElement; min: number; order: number }> = [];
  for (let order = 0; order < nodes.length; order += 1) {
    const node = nodes[order];
    if (!node || node === root) continue;
    if (typeof node.matches !== 'function') return null;
    let min = -1;
    for (let i = 0; i < selectors.length; i += 1) {
      const selector = selectors[i] as string;
      let matched = false;
      try {
        matched = node.matches(selector);
      } catch {
        return null;
      }
      if (matched) {
        min = i;
        break;
      }
    }
    if (min < 0) return null;
    items.push({ node, min, order });
  }

  // `order` keeps document order for hits that share the same earliest selector.
  items.sort((a, b) => a.min - b.min || a.order - b.order);

  let removed = 0;
  const removedAt = new Map<DomElement, number>();
  for (const { node, min } of items) {
    let blocked = false;
    for (let parent = node.parentNode; parent; parent = parent.parentNode) {
      const prior = removedAt.get(parent);
      if (prior !== undefined && prior < min) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    if (stripMatchedNode(node)) {
      removed += 1;
      removedAt.set(node, min);
    }
  }
  return removed;
}

/** 移除匹配选择器的节点，返回移除数量 */
export function removeNoise(root: DomElement, selectors: readonly string[]): number {
  if (!root || typeof root.querySelectorAll !== 'function' || selectors.length === 0) return 0;
  let removed = 0;
  let start = 0;
  while (start < selectors.length) {
    const first = selectors[start];
    if (first === undefined || !isRemovalStableSelector(first)) {
      // Unstable or malformed selector: run it alone, in its original position.
      removed += removeNoiseSequential(root, [first as string]);
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < selectors.length) {
      const next = selectors[end];
      if (next === undefined || !isRemovalStableSelector(next)) break;
      end += 1;
    }
    if (end - start >= 2) {
      const batched = removeNoiseBatched(root, selectors.slice(start, end));
      if (batched !== null) {
        removed += batched;
        start = end;
        continue;
      }
    }
    removed += removeNoiseSequential(root, selectors.slice(start, end));
    start = end;
  }
  return removed;
}

/** 提取所有 <a> 的 { href, text } */
export function collectLinks(root: DomElement): Array<{ href: string; text: string }> {
  const out: Array<{ href: string; text: string }> = [];
  for (const a of queryAll(root, 'a')) {
    const href = attr(a, 'href').trim();
    if (!href) continue;
    out.push({ href, text: cleanText(a) });
  }
  return out;
}

/** 提取所有 <img> 的 { src, alt } */
export function collectImages(root: DomElement): Array<{ src: string; alt: string }> {
  const out: Array<{ src: string; alt: string }> = [];
  for (const img of queryAll(root, 'img')) {
    const src = (attr(img, 'src') || attr(img, 'data-src') || attr(img, 'data-original')).trim();
    if (!src) continue;
    out.push({ src, alt: attr(img, 'alt').trim() });
  }
  return out;
}

/**
 * 解析 HTML 片段到 DOM (返回 body 元素)。
 *
 * linkedom 的 parseHTML 需要完整的 `<html>` 文档结构才会填充 `<body>`；
 * 只传 `<body>...</body>` 或裸片段时内容会挂在 documentElement 之后。
 * 因此这里统一包一层完整文档。
 */
export function parseFragment(html: string): { document: DomDocument; body: DomElement | null } {
  const wrapped = `<!doctype html><html><head></head><body>${html}</body></html>`;
  const { document } = parseDocument(wrapped, false);
  return { document, body: document.body ?? document.documentElement ?? null };
}

/** 把 HTML 片段解析为 DOM 元素 (用于内部子片段处理) */
export function fragmentToElement(html: string, host?: DomDocument): DomElement | null {
  if (host) return queryOne(host.documentElement ?? host, 'body') ?? host.body ?? null;
  return parseFragment(html).body;
}

/** 纯文本化 (块级标签间补换行，折叠多余空白) */
export function htmlToPlainText(html: string): string {
  const withBreaks = html
    .replace(/<\s*(script|style|noscript)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<\s*(br|hr)\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return withBreaks
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** HTML 转义 (序列化 html 格式输出时使用) */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
