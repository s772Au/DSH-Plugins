/**
 * @awk/extract — Readability 提取器。
 *
 * Node 端: linkedom `parseHTML` 构造 DOM → `new Readability(document).parse()`
 * 浏览器端: 直接使用原生 `document`（运行时检测）
 *
 * 契约 §5:
 *   createReadabilityExtractor(opts?: { useLinkedom?: boolean }): IExtractor
 */

import { Readability } from '@mozilla/readability';
import { collapseWhitespace, err, ok, type AwkResult } from '@awk/core';

import type {
  ContentBlock,
  ExtractConfig,
  ExtractResult,
  IExtractor,
} from '../types.js';
import { MIN_CONTENT_CHARS, NOISE_SELECTORS } from '../types.js';
import {
  countNodes,
  hasNativeDocument,
  linkDensity,
  paragraphCount,
  parseDocument,
  parseFragment,
  removeNoise,
  type DomDocument,
  type DomElement,
} from '../internal/dom.js';
import {
  buildMetadata,
  countWords,
  extractRawMetadata,
  leadSummary,
  type RawMetadata,
} from '../internal/metadata.js';
import {
  blocksOrMarkdown,
  blocksToHtml,
  describe,
  toBlocks,
  toPlainText,
} from '../serializers/markdown.js';

export interface ReadabilityExtractorOptions {
  /** 强制使用 linkedom (Node 端 DOM)。浏览器环境默认 false。 */
  useLinkedom?: boolean;
}

interface ReadabilityArticle {
  title: string;
  content: string;
  textContent: string;
  length: number;
  excerpt: string;
  byline: string;
  dir: string;
  siteName: string;
  lang: string;
  publishedTime: string;
}

/** 该提取器在指定环境下的名称 */
function extractorName(useLinkedom: boolean): string {
  return useLinkedom || !hasNativeDocument() ? 'readability-linkedom' : 'readability';
}

/**
 * 创建 Readability 提取器。
 * 返回的提取器永不抛异常 — 所有失败转为 AwkResult。
 */
export function createReadabilityExtractor(
  opts: ReadabilityExtractorOptions = {}
): IExtractor {
  const preferNative = !opts.useLinkedom && hasNativeDocument();
  const name = extractorName(opts.useLinkedom === true);

  return {
    name,

    canHandle(html: string): boolean {
      if (typeof html !== 'string' || html.trim().length === 0) return false;
      // Readability 需要足够的内容量；过短直接判否，交由 fallback
      return html.length >= 120;
    },

    async extract(
      html: string,
      url: string,
      config: ExtractConfig
    ): Promise<AwkResult<ExtractResult>> {
      const startedAt = Date.now();
      try {
        if (typeof html !== 'string' || html.trim().length === 0) {
          return err('EMPTY_CONTENT', 'readability: empty html input', { details: { url } });
        }

        const parsed = parseDocument(html, preferNative);
        const document = parsed.document;

        // A `text/html` body with no elements — plain text served by a
        // misconfigured origin, an empty 200, a proxy that answers with a bare
        // string — parses to a document whose `documentElement` is null.
        // Readability's `parse()` dereferences
        // `documentElement.firstElementChild` and throws a TypeError, which then
        // reached the caller as "EXTRACTION_FAILED — Cannot destructure property
        // 'firstElementChild' of 'documentElement' as it is null": an internal
        // message that says nothing about the page. Report the truth instead, so
        // the chain falls through to the text extractor and the caller receives
        // the body it actually got.
        if (!document.documentElement) {
          return err('EMPTY_CONTENT', 'readability: response has no html elements', {
            details: { url, htmlBytes: Buffer.byteLength(html, 'utf8') },
          });
        }

        // 元数据必须在 Readability 改写 DOM 之前采集
        const rawMetadata = extractRawMetadata(document, url);
        const nodeCount = countNodes(document.documentElement ?? document);

        // 预清洗: 去掉脚本/导航/页脚/广告等噪音 (契约 §5 行为要求 6)。
        // Readability 自身会做一部分清洗，但对明显广告 div 不够积极，
        // 因此这里先剔除，避免噪音混入正文。
        const removedNodes = removeNoise(
          document.documentElement ?? (document as unknown as DomElement),
          NOISE_SELECTORS
        );

        const article = runReadability(document, url);
        if (!article) {
          return err('EXTRACTION_FAILED', 'readability: parse() returned null', {
            details: { url, htmlBytes: Buffer.byteLength(html, 'utf8') },
          });
        }

        const articleHtml = typeof article.content === 'string' ? article.content : '';
        const textContent = collapseWhitespace(article.textContent ?? '');
        if (!articleHtml.trim() || textContent.length === 0) {
          return err('EMPTY_CONTENT', 'readability: no article body recovered', {
            details: { url, textLength: textContent.length },
          });
        }

        // --- 正文结构 ---
        const blocks = toBlocks(articleHtml);
        const structure: ContentBlock[] = blocks.ok ? blocks.value : [];

        // --- 文本 ---
        const plain = toPlainText(articleHtml);
        const text = (plain.ok ? plain.value : textContent).trim();

        // --- Markdown (结构块优先, turndown 兜底) ---
        const markdown = blocksOrMarkdown(articleHtml, structure, text);

        // --- 质量指标 (对提取后的正文 DOM 计算) ---
        const scoreBody = parseFragment(articleHtml).body;
        const density = scoreBody ? linkDensity(scoreBody) : 0;
        const paras = scoreBody ? paragraphCount(scoreBody) : 0;

        const title = collapseWhitespace(article.title ?? '') || rawMetadata.title || '';
        const merged = mergeMetadata(rawMetadata, article, title);

        const metadata = buildMetadata({
          raw: merged,
          textLength: text.length,
          linkDensity: density,
          paragraphCount: paras,
          extractorUsed: name,
          wordCount: countWords(text),
          fallbackTitle: title,
          excerpt: article.excerpt,
        });

        const warnings: string[] = [];
        if (text.length < MIN_CONTENT_CHARS) {
          warnings.push(
            `readability body shorter than ${MIN_CONTENT_CHARS} chars (${text.length})`
          );
        }
        if (!metadata.title) warnings.push('title not recovered');

        const result: ExtractResult = {
          url,
          title: metadata.title ?? title,
          content: markdown,
          markdown,
          text,
          html: blocksToHtml(structure) || articleHtml,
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
            extractorChain: [name],
            removedNodes,
            domNodes: nodeCount,
            ...(parsed.source === 'browser' ? { spaEvidence: ['native-document'] } : {}),
          },
        };

        if (config.generateSummary) {
          const summary = leadSummary(text);
          if (summary) result.metadata.excerpt = summary;
        }

        return ok(result);
      } catch (e) {
        return err('EXTRACTION_FAILED', `readability: ${describe(e)}`, { cause: e });
      }
    },
  };
}

/** 合并 DOM 元数据与 Readability 自身解析出的字段 (Readability 优先) */
function mergeMetadata(
  raw: RawMetadata,
  article: ReadabilityArticle,
  title: string
): RawMetadata {
  const merged: RawMetadata = { ...raw, og: { ...raw.og }, jsonLd: [...raw.jsonLd] };
  const byline = collapseWhitespace(article.byline ?? '');
  const siteName = collapseWhitespace(article.siteName ?? '');
  const lang = collapseWhitespace(article.lang ?? '');
  const published = collapseWhitespace(article.publishedTime ?? '');
  const excerpt = collapseWhitespace(article.excerpt ?? '');
  if (byline) {
    merged.byline = byline;
    if (!merged.author) merged.author = byline;
  }
  if (siteName) merged.siteName = siteName;
  if (lang) merged.language = lang;
  if (published) merged.publishedAt = published;
  if (excerpt && !merged.excerpt) merged.excerpt = excerpt;
  if (title) merged.title = title;
  return merged;
}

/** 在独立文档副本上运行 Readability (避免污染调用方 DOM) */
function runReadability(document: DomDocument, url: string): ReadabilityArticle | null {
  try {
    const target = hasNativeDocument()
      ? ((document.cloneNode?.(true) as unknown as DomDocument | undefined) ?? document)
      : document;
    const reader = new Readability(target as unknown as Document, {
      keepClasses: false,
      charThreshold: 100,
    });
    const parsed = reader.parse() as Partial<ReadabilityArticle> | null;
    if (!parsed) return null;
    return {
      title: parsed.title ?? '',
      content: parsed.content ?? '',
      textContent: parsed.textContent ?? '',
      length: parsed.length ?? 0,
      excerpt: parsed.excerpt ?? '',
      byline: parsed.byline ?? '',
      dir: parsed.dir ?? '',
      siteName: parsed.siteName ?? '',
      lang: parsed.lang ?? '',
      publishedTime: parsed.publishedTime ?? '',
    };
  } catch (e) {
    throw new Error(`Readability.parse() failed for ${url}: ${describe(e)}`, { cause: e });
  }
}

/** 便捷函数: 一次性提取 */
export async function readabilityExtract(
  html: string,
  url: string,
  config: ExtractConfig = {}
): Promise<AwkResult<ExtractResult>> {
  return createReadabilityExtractor().extract(html, url, config);
}
