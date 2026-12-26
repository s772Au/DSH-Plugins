/**
 * @awk/extract — HTML 序列化: Markdown (Turndown + GFM) / 纯文本 / 语义块。
 *
 * 契约 §5:
 *   toMarkdown(html, opts?) → AwkResult<string>
 *   toPlainText(html)       → AwkResult<string>
 *   toBlocks(html)          → AwkResult<ContentBlock[]>
 */

import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { err, ok, type AwkResult } from '@awk/core';

import type { ContentBlock, MarkdownOptions } from '../types.js';
import {
  attr,
  cleanText,
  elementChildren,
  escapeHtml,
  htmlToPlainText,
  parseFragment,
  queryAll,
  queryOne,
  tagNameOf,
  textOf,
  type DomElement,
} from '../internal/dom.js';

// ============================================================================
// Turndown 实例
// ============================================================================

const TURNDOWN_OPTIONS = {
  headingStyle: 'atx',
  hr: '---',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  fence: '```',
  emDelimiter: '_',
  strongDelimiter: '**',
  linkStyle: 'inlined',
} as const;

/** 创建配置好的 Turndown 服务 (gfm 默认开启) */
export function createTurndown(opts?: MarkdownOptions): TurndownService {
  const service = new TurndownService({ ...TURNDOWN_OPTIONS });
  if (opts?.gfm !== false) {
    service.use(gfm);
  }
  // 清理残留的脚本/样式/表单控件
  service.remove(['script', 'style', 'noscript', 'iframe', 'head', 'meta', 'link']);
  return service;
}

// ============================================================================
// 危险 scheme 清理
// ============================================================================

/**
 * Schemes that must never survive into markdown handed to the model.
 *
 * The markdown is rendered by clients that trust their own hrefs, so a fetched
 * page carrying `<a href="javascript:…">` would become a script URL the reader
 * can click in the GUI origin. Turndown drops `data:` for images but not for
 * links, and it passes `javascript:`/`vbscript:` through unchanged.
 */
const BLOCKED_HREF_SCHEMES = /^(?:javascript|vbscript|data|file|about):/i;

/** Strip control characters before matching: browsers ignore them inside a scheme. */
function isBlockedHref(value: string): boolean {
  const probe = value.replace(/[\u0000-\u0020\u007f]/g, '');
  return BLOCKED_HREF_SCHEMES.test(probe);
}

/**
 * Remove blocked href/src values from a fragment before serialization.
 *
 * Runs unconditionally (not only when a base URL is known) so an absolute
 * `javascript:` link cannot reach the markdown output. The element stays, its
 * text is preserved, the dangerous target is dropped.
 */
export function sanitizeHrefs(html: string): string {
  if (!html || html.indexOf(':') === -1) return html;
  try {
    const { body } = parseFragment(html);
    if (!body) return html;
    for (const a of queryAll(body, 'a[href]')) {
      const href = attr(a, 'href');
      if (href && isBlockedHref(href) && a.getAttribute) {
        try {
          (a as unknown as { setAttribute: (n: string, v: string) => void }).setAttribute('href', '');
        } catch {
          /* ignore */
        }
      }
    }
    for (const img of queryAll(body, 'img[src]')) {
      const src = attr(img, 'src');
      if (src && isBlockedHref(src) && img.getAttribute) {
        try {
          (img as unknown as { setAttribute: (n: string, v: string) => void }).setAttribute('src', '');
        } catch {
          /* ignore */
        }
      }
    }
    return body.innerHTML ?? html;
  } catch {
    return html;
  }
}

// ============================================================================
// 相对 URL 绝对化
// ============================================================================

function absolutize(value: string, baseUrl?: string): string {
  if (!value) return value;
  if (isBlockedHref(value)) return '';
  if (!baseUrl) return value;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return value;
  try {
    return new URL(value, baseUrl).href;
  } catch {
    return value;
  }
}

/**
 * 把 HTML 片段中的相对 href/src 改写为绝对地址。
 * 无法解析时原样保留 (不抛错)。
 */
export function absolutizeHtml(html: string, baseUrl?: string): string {
  if (!baseUrl) return html;
  try {
    const { body } = parseFragment(html);
    if (!body) return html;
    for (const a of queryAll(body, 'a[href]')) {
      const href = attr(a, 'href');
      const abs = absolutize(href, baseUrl);
      if (abs !== href && a.getAttribute) {
        try {
          (a as unknown as { setAttribute: (n: string, v: string) => void }).setAttribute(
            'href',
            abs
          );
        } catch {
          /* ignore */
        }
      }
    }
    for (const img of queryAll(body, 'img[src]')) {
      const src = attr(img, 'src');
      const abs = absolutize(src, baseUrl);
      if (abs !== src && img.getAttribute) {
        try {
          (img as unknown as { setAttribute: (n: string, v: string) => void }).setAttribute(
            'src',
            abs
          );
        } catch {
          /* ignore */
        }
      }
    }
    return body.innerHTML ?? html;
  } catch {
    return html;
  }
}

// ============================================================================
// toMarkdown
// ============================================================================

/**
 * HTML → Markdown (GFM: 表格/删除线/任务列表)。
 * 失败时返回 EXTRACTION_FAILED，不抛异常。
 */
export function toMarkdown(html: string, opts?: MarkdownOptions): AwkResult<string> {
  try {
    if (typeof html !== 'string') {
      return err('INVALID_ARGUMENT', 'toMarkdown: html must be a string');
    }
    // Dangerous schemes are stripped before any URL rewriting so the markdown
    // can never carry `javascript:`/`vbscript:`/`data:`/`file:` targets into the
    // model-visible output, whether or not a base URL is known.
    const sanitized = sanitizeHrefs(html);
    const prepared = opts?.baseUrl ? absolutizeHtml(sanitized, opts.baseUrl) : sanitized;
    const service = createTurndown(opts);
    const markdown = normalizeMarkdown(service.turndown(prepared));
    return ok(markdown);
  } catch (e) {
    return err('EXTRACTION_FAILED', `toMarkdown failed: ${describe(e)}`, { cause: e });
  }
}

/**
 * Article HTML → Markdown for the extractors.
 *
 * Structured blocks are normally the better (and much cheaper) source. The
 * full Turndown conversion used to run unconditionally and was then thrown
 * away whenever `blocksToMarkdown` produced text, which cost ~70 ms on a
 * 190 KB article. Convert lazily so Turndown only runs as the fallback it was
 * meant to be.
 */
export function blocksOrMarkdown(
  html: string,
  structure: readonly ContentBlock[],
  fallbackText: string
): string {
  const fromBlocks = blocksToMarkdown(structure);
  if (fromBlocks.trim().length > 0) return fromBlocks.trim();
  const converted = toMarkdown(html, { gfm: true });
  return (converted.ok ? converted.value : fallbackText).trim();
}

/** 归一化 turndown 输出: 去多余空行、行尾空格 */
function normalizeMarkdown(md: string): string {
  return md
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ============================================================================
// toPlainText
// ============================================================================

/** HTML → 纯文本 (去脚本/样式，块级补换行) */
export function toPlainText(html: string): AwkResult<string> {
  try {
    if (typeof html !== 'string') {
      return err('INVALID_ARGUMENT', 'toPlainText: html must be a string');
    }
    return ok(htmlToPlainText(html));
  } catch (e) {
    return err('EXTRACTION_FAILED', `toPlainText failed: ${describe(e)}`, { cause: e });
  }
}

// ============================================================================
// toBlocks
// ============================================================================

const HEADING_LEVELS: Record<string, number> = {
  h1: 1,
  h2: 2,
  h3: 3,
  h4: 4,
  h5: 5,
  h6: 6,
};

const CONTAINER_TAGS = new Set([
  'div',
  'section',
  'article',
  'main',
  'header',
  'body',
  'html',
  'figure',
  'figcaption',
  'details',
  'summary',
]);

/**
 * HTML → 语义内容块数组。
 * 无法识别的内容降级为 paragraph，保证不丢正文。
 */
export function toBlocks(html: string): AwkResult<ContentBlock[]> {
  try {
    if (typeof html !== 'string') {
      return err('INVALID_ARGUMENT', 'toBlocks: html must be a string');
    }
    const { body: root } = parseFragment(html);
    if (!root) return ok([]);
    const blocks: ContentBlock[] = [];
    walkBlocks(root, blocks, 0);
    return ok(blocks);
  } catch (e) {
    return err('EXTRACTION_FAILED', `toBlocks failed: ${describe(e)}`, { cause: e });
  }
}

const MAX_BLOCK_DEPTH = 24;

function walkBlocks(node: DomElement, out: ContentBlock[], depth: number): void {
  if (depth > MAX_BLOCK_DEPTH) return;
  for (const child of elementChildren(node)) {
    const tag = tagNameOf(child);

    const headingLevel = HEADING_LEVELS[tag];
    if (headingLevel !== undefined) {
      const text = cleanText(child);
      if (text) out.push({ type: 'heading', level: headingLevel, content: text });
      continue;
    }

    switch (tag) {
      case 'p': {
        const content = inlineMarkdown(child);
        if (content) out.push({ type: 'paragraph', content });
        break;
      }
      case 'pre': {
        const codeEl = queryOne(child, 'code') ?? child;
        const language = detectLanguage(codeEl) || detectLanguage(child);
        const code = textOf(codeEl).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
        if (code.trim()) {
          out.push({ type: 'code', content: code, ...(language ? { language } : {}) });
        }
        break;
      }
      case 'table': {
        const tableData = extractTable(child);
        if (tableData) out.push({ type: 'table', content: '', tableData });
        break;
      }
      case 'ul':
      case 'ol': {
        const listBlock = extractList(child, tag === 'ol');
        if (listBlock) out.push(listBlock);
        break;
      }
      case 'blockquote': {
        const content = blockquoteMarkdown(child);
        if (content) out.push({ type: 'quote', content });
        break;
      }
      case 'hr': {
        out.push({ type: 'hr', content: '' });
        break;
      }
      case 'img': {
        const img = imageBlock(child);
        if (img) out.push(img);
        break;
      }
      case 'figure': {
        // <figure><img><figcaption>text</figcaption></figure>
        const img = queryOne(child, 'img');
        if (img) {
          const block = imageBlock(img);
          if (block) out.push(block);
          const caption = queryOne(child, 'figcaption');
          const captionText = cleanText(caption);
          if (captionText) out.push({ type: 'paragraph', content: captionText });
        } else {
          walkBlocks(child, out, depth + 1);
        }
        break;
      }
      case 'script':
      case 'style':
      case 'noscript':
      case 'iframe':
      case 'svg':
      case 'canvas':
      case 'template':
      case 'form':
        break;
      default: {
        if (CONTAINER_TAGS.has(tag)) {
          walkBlocks(child, out, depth + 1);
          break;
        }
        const hasBlockChild = elementChildren(child).some((c) =>
          isBlockTag(tagNameOf(c))
        );
        if (hasBlockChild) {
          walkBlocks(child, out, depth + 1);
        } else {
          const content = inlineMarkdown(child);
          if (content) out.push({ type: 'paragraph', content });
        }
        break;
      }
    }
  }
}

function isBlockTag(tag: string): boolean {
  return (
    HEADING_LEVELS[tag] !== undefined ||
    tag === 'p' ||
    tag === 'pre' ||
    tag === 'table' ||
    tag === 'ul' ||
    tag === 'ol' ||
    tag === 'blockquote' ||
    tag === 'hr' ||
    tag === 'img' ||
    tag === 'figure' ||
    CONTAINER_TAGS.has(tag)
  );
}

/** 行内元素 → 行内 Markdown (链接/强调/代码)，折叠块级换行 */
function inlineMarkdown(node: DomElement): string {
  const inner = node.innerHTML;
  if (!inner) return cleanText(node);
  try {
    const service = createTurndown({ gfm: false });
    const md = service.turndown(inner);
    return md.replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  } catch {
    return cleanText(node);
  }
}

function blockquoteMarkdown(node: DomElement): string {
  const inner = node.innerHTML;
  if (!inner) return cleanText(node);
  try {
    const service = createTurndown({ gfm: true });
    return service
      .turndown(inner)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+$/gm, '')
      .trim();
  } catch {
    return cleanText(node);
  }
}

function detectLanguage(node: DomElement): string {
  const className = attr(node, 'class');
  const match = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/i.exec(className);
  if (match?.[1]) return match[1];
  const dataLang = attr(node, 'data-lang') || attr(node, 'data-language');
  return dataLang.trim();
}

function imageBlock(img: DomElement): ContentBlock | null {
  const src = attr(img, 'src') || attr(img, 'data-src') || attr(img, 'data-original');
  if (!src.trim()) return null;
  const alt = attr(img, 'alt').trim();
  return {
    type: 'image',
    content: alt,
    imageData: { src: src.trim(), ...(alt ? { alt } : {}) },
  };
}

/** 表格 → { headers, rows }；无 <thead> 时首行作表头 */
function extractTable(table: DomElement): { headers: string[]; rows: string[][] } | null {
  const rowEls = queryAll(table, 'tr');
  if (rowEls.length === 0) return null;

  const toCells = (tr: DomElement): string[] => {
    const cells = elementChildren(tr).filter((c) => {
      const t = tagNameOf(c);
      return t === 'td' || t === 'th';
    });
    return cells.map((c) => cleanText(c));
  };

  const thead = queryOne(table, 'thead');
  let headers: string[] = [];
  let bodyRows: string[][] = [];

  if (thead) {
    const headerRow = queryOne(thead, 'tr');
    if (headerRow) headers = toCells(headerRow);
    bodyRows = queryAll(table, 'tbody tr').map(toCells);
    if (bodyRows.length === 0) {
      bodyRows = rowEls
        .filter((tr) => !isDescendantOf(tr, thead))
        .map(toCells);
    }
  } else {
    const first = rowEls[0];
    if (!first) return null;
    headers = toCells(first);
    bodyRows = rowEls.slice(1).map(toCells);
  }

  if (headers.length === 0 && bodyRows.length === 0) return null;
  const width = Math.max(headers.length, ...bodyRows.map((r) => r.length), 0);
  const pad = (row: string[]): string[] =>
    Array.from({ length: width }, (_, i) => row[i] ?? '');
  return { headers: pad(headers), rows: bodyRows.map(pad) };
}

function isDescendantOf(node: DomElement, ancestor: DomElement): boolean {
  let current: DomElement | null | undefined = node.parentNode;
  let guard = 0;
  while (current && guard < 64) {
    if (current === ancestor) return true;
    current = current.parentNode;
    guard += 1;
  }
  return false;
}

/** 列表 → Markdown 列表块；含 checkbox 时标记为 task */
function extractList(list: DomElement, ordered: boolean): ContentBlock | null {
  const items = elementChildren(list).filter((c) => tagNameOf(c) === 'li');
  if (items.length === 0) return null;

  const hasCheckbox = queryOne(list, 'input[type="checkbox"]') !== null;
  const lines: string[] = [];
  items.forEach((li, index) => {
    const checkbox = queryOne(li, 'input[type="checkbox"]');
    let text: string;
    if (checkbox) {
      const checked =
        attr(checkbox, 'checked') !== '' ||
        (checkbox as unknown as { checked?: boolean }).checked === true;
      const rest = inlineMarkdown(li).replace(/^\[[ xX]\]\s*/, '');
      text = `[${checked ? 'x' : ' '}] ${rest}`;
    } else {
      text = inlineMarkdown(li);
    }
    const marker = ordered ? `${index + 1}.` : '-';
    lines.push(`${marker} ${text}`.trim());
    // 嵌套列表
    for (const nested of elementChildren(li)) {
      const tag = tagNameOf(nested);
      if (tag === 'ul' || tag === 'ol') {
        const nestedBlock = extractList(nested, tag === 'ol');
        if (nestedBlock) {
          for (const line of nestedBlock.content.split('\n')) {
            if (line) lines.push(`  ${line}`);
          }
        }
      }
    }
  });

  if (lines.length === 0) return null;
  return {
    type: 'list',
    content: lines.join('\n'),
    listType: hasCheckbox ? 'task' : ordered ? 'ordered' : 'unordered',
  };
}

// ============================================================================
// 结构块 → Markdown / HTML (供 pipeline 序列化)
// ============================================================================

/** ContentBlock[] → Markdown 文本 */
export function blocksToMarkdown(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, block.level ?? 2));
        parts.push(`${'#'.repeat(level)} ${block.content}`);
        break;
      }
      case 'code': {
        parts.push(`\`\`\`${block.language ?? ''}\n${block.content}\n\`\`\``);
        break;
      }
      case 'table': {
        parts.push(tableToMarkdown(block.tableData));
        break;
      }
      case 'image': {
        const alt = block.imageData?.alt ?? block.content ?? '';
        parts.push(`![${alt}](${block.imageData?.src ?? ''})`);
        break;
      }
      case 'hr': {
        parts.push('---');
        break;
      }
      case 'quote': {
        parts.push(
          block.content
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n')
        );
        break;
      }
      case 'list':
      case 'paragraph':
      default: {
        if (block.content) parts.push(block.content);
        break;
      }
    }
  }
  return normalizeMarkdown(parts.filter((p) => p.trim().length > 0).join('\n\n'));
}

function tableToMarkdown(data?: { headers: string[]; rows: string[][] }): string {
  if (!data) return '';
  const { headers, rows } = data;
  const width = Math.max(headers.length, ...rows.map((r) => r.length), 1);
  const cell = (v: string | undefined): string => (v ?? '').replace(/\|/g, '\\|').trim();
  const headerLine = `| ${Array.from({ length: width }, (_, i) => cell(headers[i])).join(' | ')} |`;
  const divider = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  const bodyLines = rows.map(
    (row) => `| ${Array.from({ length: width }, (_, i) => cell(row[i])).join(' | ')} |`
  );
  return [headerLine, divider, ...bodyLines].join('\n');
}

/** ContentBlock[] → 精简语义 HTML */
export function blocksToHtml(blocks: readonly ContentBlock[]): string {
  const out: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, block.level ?? 2));
        out.push(`<h${level}>${escapeHtml(block.content)}</h${level}>`);
        break;
      }
      case 'paragraph':
        out.push(`<p>${escapeHtml(block.content)}</p>`);
        break;
      case 'code':
        out.push(
          `<pre><code${block.language ? ` class="language-${escapeHtml(block.language)}"` : ''}>${escapeHtml(block.content)}</code></pre>`
        );
        break;
      case 'quote':
        out.push(`<blockquote>${escapeHtml(block.content)}</blockquote>`);
        break;
      case 'table': {
        const data = block.tableData;
        if (!data) break;
        const head = `<thead><tr>${data.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>`;
        const body = `<tbody>${data.rows
          .map((row) => `<tr>${row.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody>`;
        out.push(`<table>${head}${body}</table>`);
        break;
      }
      case 'list': {
        const tag = block.listType === 'ordered' ? 'ol' : 'ul';
        const items = block.content
          .split('\n')
          .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim())
          .filter((line) => line.length > 0);
        out.push(`<${tag}>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</${tag}>`);
        break;
      }
      case 'image':
        out.push(
          `<img src="${escapeHtml(block.imageData?.src ?? '')}" alt="${escapeHtml(block.imageData?.alt ?? '')}">`
        );
        break;
      case 'hr':
        out.push('<hr>');
        break;
      default:
        break;
    }
  }
  return out.join('\n');
}

/** 通用错误描述 */
export function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
