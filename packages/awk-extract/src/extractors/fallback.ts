/**
 * @awk/extract — 启发式兜底提取器。
 *
 * 当 Readability 失败、或正文短于阈值时使用:
 *   1. 预处理 (去 script/style/nav/footer/aside + 广告 class)
 *   2. 在候选块 (`p`/`div`/`article`/`section`/`main`/`td`) 中找"最大文本块"
 *   3. 文本量不足时降级到 `<body>` 全文
 *
 * 契约 §5:
 *   createFallbackExtractor(): IExtractor
 *   行为要求 2: readability 失败/正文过短 → 简易启发式（最大文本块）
 */

import { collapseWhitespace, err, ok, type AwkResult } from '@awk/core';

import type { ContentBlock, ExtractConfig, ExtractResult, IExtractor } from '../types.js';
import { MIN_CONTENT_CHARS, NOISE_SELECTORS } from '../types.js';
import {
  cleanText,
  countNodes,
  elementChildren,
  hasNativeDocument,
  candidateTextLength,
  linkDensity,
  paragraphCount,
  parseDocument,
  queryAll,
  removeNoise,
  tagNameOf,
  type DomDocument,
  type DomElement,
} from '../internal/dom.js';
import {
  buildMetadata,
  countWords,
  extractRawMetadata,
  leadSummary,
} from '../internal/metadata.js';
import {
  blocksOrMarkdown,
  blocksToHtml,
  describe,
  toBlocks,
  toPlainText,
} from '../serializers/markdown.js';

/** 候选容器选择器 (按"文本块"语义) */
const CANDIDATE_SELECTORS: readonly string[] = [
  'article',
  'main',
  '[role="main"]',
  '[itemprop="articleBody"]',
  '.article-content',
  '.post-content',
  '.entry-content',
  '.content',
  '#content',
  'section',
  'div',
  'td',
];

export interface FallbackExtractorOptions {
  /** 额外移除的选择器 */
  extraSelectors?: string[];
  /** 最大文本块的最小字符数 (低于此值降级到 body) */
  minChars?: number;
}

interface Candidate {
  element: DomElement;
  selector: string;
  textLength: number;
  linkDensity: number;
  paragraphs: number;
  score: number;
  tagName: string;
}

/**
 * 创建启发式兜底提取器。
 * 返回的提取器永不抛异常。
 */
export function createFallbackExtractor(opts: FallbackExtractorOptions = {}): IExtractor {
  const minChars = opts.minChars ?? MIN_CONTENT_CHARS;
  const extraSelectors = opts.extraSelectors ?? [];

  return {
    name: 'fallback-heuristic',

    canHandle(html: string): boolean {
      return typeof html === 'string' && html.trim().length > 0;
    },

    async extract(
      html: string,
      url: string,
      config: ExtractConfig
    ): Promise<AwkResult<ExtractResult>> {
      const startedAt = Date.now();
      try {
        if (typeof html !== 'string' || html.trim().length === 0) {
          return err('EMPTY_CONTENT', 'fallback: empty html input', { details: { url } });
        }

        const parsed = parseDocument(html, true);
        const document = parsed.document;

        // 元数据在清洗前采集
        const rawMetadata = extractRawMetadata(document, url);
        const root = document.documentElement ?? (document as DomElement);
        const nodeCount = countNodes(root);

        // --- 预处理: 移除噪音节点 ---
        const removed = removeNoise(root, [...NOISE_SELECTORS, ...extraSelectors]);

        // --- 选最大文本块 ---
        const candidate = selectBestCandidate(root, config);
        const chosen: DomElement = candidate?.element ?? document.body ?? root;
        let chosenHtml = chosen.innerHTML ?? chosen.textContent ?? '';

        // --- 文本 ---
        const plain = toPlainText(chosenHtml);
        let text = (plain.ok ? plain.value : cleanText(chosen)).trim();

        // Fallback to the whole document whenever the chosen block is too thin.
        // This covers pages without a <body> element, and bodies that only wrap
        // an <article>/<main> the noise-stripping pass emptied out.
        // A page whose <body> carries no text has no article — the <title> in
        // <head> must never be promoted to body text, otherwise "title-only"
        // shells (SPA placeholders, error pages) would look extractable.
        const bodyText = document.body ? cleanText(document.body) : '';
        if (text.length < minChars && bodyText.length >= minChars) {
          const docText = toPlainText(root.innerHTML ?? html);
          const docValue = docText.ok ? docText.value.trim() : '';
          if (docValue.length > text.length) {
            text = docValue;
            chosenHtml = root.innerHTML ?? html;
          }
        }

        if (text.length === 0) {
          return err('EMPTY_CONTENT', 'fallback: no text content found', {
            details: { url },
          });
        }

        // --- 结构 / 格式 ---
        const blocks = toBlocks(chosenHtml);
        const structure: ContentBlock[] = blocks.ok ? blocks.value : [];
        const markdown = blocksOrMarkdown(chosenHtml, structure, text);

        // --- 指标 ---
        const density = candidate?.linkDensity ?? (document.body ? linkDensity(document.body) : 0);
        const paras = candidate?.paragraphs ?? (document.body ? paragraphCount(document.body) : 0);
        // 标题优先级: og:title/meta title 与 <title> 合并后，若与 h1 明显不符则用 h1
        const docTitle = collapseWhitespace(rawMetadata.title ?? document.title ?? '');
        const headingTitle = deriveTitle(root);
        const title = pickTitle(docTitle, headingTitle) || headingTitle;

        const metadata = buildMetadata({
          // 标题已被启发式校正，覆盖原始 <title> 以便下游一致
          raw: { ...rawMetadata, ...(title ? { title } : {}) },
          textLength: text.length,
          linkDensity: density,
          paragraphCount: paras,
          extractorUsed: 'fallback-heuristic',
          wordCount: countWords(text),
          fallbackTitle: title,
        });

        const warnings: string[] = [];
        if (text.length < minChars) {
          warnings.push(`fallback body shorter than ${minChars} chars (${text.length})`);
        }
        if (removed > 0) warnings.push(`removed ${removed} noise nodes`);
        if (!candidate) warnings.push('no candidate container; used <body>');

        const result: ExtractResult = {
          url,
          title: metadata.title ?? title,
          content: markdown,
          markdown,
          text,
          html: blocksToHtml(structure) || chosenHtml,
          metadata,
          structure,
          timing: {
            fetchMs: 0,
            renderMs: 0,
            extractMs: Date.now() - startedAt,
            totalMs: Date.now() - startedAt,
          },
          diagnostics: {
            htmlBytes: Buffer.byteLength(html, 'utf8'),
            truncated: false,
            renderStrategyUsed: config.render === 'spa' ? 'spa' : 'static',
            warnings,
            extractorChain: ['fallback-heuristic'],
            removedNodes: removed,
            domNodes: nodeCount,
          },
        };

        if (config.generateSummary) {
          const summary = leadSummary(text);
          if (summary) result.metadata.excerpt = summary;
        }

        return ok(result);
      } catch (e) {
        return err('EXTRACTION_FAILED', `fallback: ${describe(e)}`, { cause: e });
      }
    },
  };
}

/**
 * 选最大文本块。
 * 评分 = 自有文本长度 × (1 - 链接密度) × (1 + 段落数权重) × 标签权重
 * 纯导航/低文本容器会被排除。
 */
export function selectBestCandidate(
  root: DomElement,
  config?: ExtractConfig
): Candidate | null {
  const minChars = MIN_CONTENT_CHARS;
  const candidates: Candidate[] = [];

  for (const selector of CANDIDATE_SELECTORS) {
    for (const element of queryAll(root, selector)) {
      const textLength = candidateTextLength(element);
      if (textLength < minChars) continue;

      const density = linkDensity(element);
      if (density > 0.6) continue; // 导航/链接列表

      const paragraphs = paragraphCount(element);
      const tagName = tagNameOf(element);
      const tagWeight = tagWeightOf(selector, tagName);
      const score =
        textLength * (1 - density) * (1 + Math.min(paragraphs, 20) / 20) * tagWeight;

      candidates.push({
        element,
        selector,
        textLength,
        linkDensity: density,
        paragraphs,
        score,
        tagName,
      });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return null;

  // 优先语义标签: 若 article/main 得分达最优的 70% 以上，取语义容器
  const semantic = candidates.find(
    (c) => c.tagName === 'article' || c.tagName === 'main'
  );
  if (semantic && semantic.score >= best.score * 0.7) return semantic;

  return best;
}

function tagWeightOf(selector: string, tagName: string): number {
  if (tagName === 'article') return 1.3;
  if (tagName === 'main') return 1.2;
  if (tagName === 'td') return 0.8;
  if (selector.startsWith('.') || selector.startsWith('#')) return 1.05;
  if (tagName === 'div') return 0.95;
  return 1;
}

/**
 * 选择标题: 文档 title 若为空或明显是站点名/占位 (过短、等于 host),
 * 则优先使用首个 h1。
 */
function pickTitle(docTitle: string, headingTitle: string): string {
  if (!docTitle) return headingTitle;
  if (!headingTitle) return docTitle;
  if (docTitle.length < 4) return headingTitle;
  // h1 明显更具体 (文档 title 不含 h1 关键词) 时优先 h1
  const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const h = normalize(headingTitle);
  if (h.length > 0 && !normalize(docTitle).includes(h)) {
    const words = h.split(' ').filter((w) => w.length > 3);
    const matched = words.filter((w) => normalize(docTitle).includes(w)).length;
    if (words.length > 0 && matched / words.length < 0.5) return headingTitle;
  }
  return docTitle;
}

/** 无 title/meta 时从首个 h1 推导标题 */
function deriveTitle(root: DomElement): string {
  const h1 = queryAll(root, 'h1')[0];
  if (h1) {
    const text = cleanText(h1);
    if (text) return text;
  }
  return '';
}

/** 调试辅助: 返回候选评分列表 */
export function scoreCandidates(html: string): Candidate[] {
  const { document } = parseDocument(html, false);
  const root = document.documentElement ?? (document as DomElement);
  const candidates: Candidate[] = [];
  for (const selector of CANDIDATE_SELECTORS) {
    for (const element of queryAll(root, selector)) {
      const textLength = candidateTextLength(element);
      if (textLength === 0) continue;
      const density = linkDensity(element);
      const paragraphs = paragraphCount(element);
      candidates.push({
        element,
        selector,
        textLength,
        linkDensity: density,
        paragraphs,
        score: textLength * (1 - density),
        tagName: tagNameOf(element),
      });
    }
  }
  return candidates.sort((a, b) => b.score - a.score);
}

/** 未使用的内部导出保持 (供测试) */
export const __internal = { CANDIDATE_SELECTORS, elementChildren, hasNativeDocument, queryAll };
