/**
 * @awk/extract — 内部: 元数据提取 (OG / meta / JSON-LD / canonical)。
 */

import { collapseWhitespace, parseJson } from '@awk/core';

import type { ExtractMetadata } from '../types.js';
import {
  attr,
  cleanText,
  parseDocument,
  queryAll,
  queryOne,
  tagNameOf,
  type DomDocument,
  type DomElement,
} from './dom.js';

/** 已提取的原始元数据 (未计算 wordCount / score) */
export interface RawMetadata {
  title?: string;
  byline?: string;
  excerpt?: string;
  siteName?: string;
  language?: string;
  publishedAt?: string;
  author?: string;
  keywords?: string[];
  canonicalUrl?: string;
  og: Record<string, string>;
  jsonLd: unknown[];
}

const EMPTY_RAW: RawMetadata = { og: {}, jsonLd: [] };

function nonEmpty(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 从 DOM 提取原始元数据 */
export function extractRawMetadata(
  document: DomDocument,
  url?: string
): RawMetadata {
  const result: RawMetadata = { og: {}, jsonLd: [] };
  if (!document) return result;

  const head = document.head ?? queryOne(document.documentElement ?? document, 'head');

  // --- 基础 meta ---
  const metaMap = new Map<string, string>();
  for (const meta of queryAll(document.documentElement ?? document, 'meta')) {
    const key = (
      attr(meta, 'property') ||
      attr(meta, 'name') ||
      attr(meta, 'itemprop') ||
      attr(meta, 'http-equiv')
    )
      .trim()
      .toLowerCase();
    const content = attr(meta, 'content');
    if (key && content && !metaMap.has(key)) metaMap.set(key, content);
  }

  // --- OpenGraph ---
  for (const [key, value] of metaMap) {
    if (key.startsWith('og:') || key.startsWith('article:') || key.startsWith('twitter:')) {
      result.og[key] = value;
    }
  }

  // --- title ---
  const ogTitle = nonEmpty(result.og['og:title']) ?? nonEmpty(result.og['twitter:title']);
  const docTitle = nonEmpty(document.title) ?? nonEmpty(cleanText(head ? queryOne(head, 'title') : null));
  result.title = ogTitle ?? docTitle;

  // --- 描述 ---
  result.excerpt =
    nonEmpty(metaMap.get('description')) ??
    nonEmpty(result.og['og:description']) ??
    nonEmpty(metaMap.get('twitter:description'));

  // --- 作者 / 署名 ---
  result.author =
    nonEmpty(metaMap.get('author')) ??
    nonEmpty(metaMap.get('article:author')) ??
    nonEmpty(metaMap.get('twitter:creator')) ??
    nonEmpty(metaMap.get('byl'));
  result.byline = result.author ?? nonEmpty(metaMap.get('article:author'));

  // --- 站点名 ---
  result.siteName =
    nonEmpty(result.og['og:site_name']) ?? nonEmpty(metaMap.get('application-name'));

  // --- 语言 ---
  const htmlEl = document.documentElement;
  result.language =
    nonEmpty(attr(htmlEl ?? null, 'lang')) ??
    nonEmpty(metaMap.get('content-language')) ??
    nonEmpty(metaMap.get('language'));

  // --- 发布时间 ---
  result.publishedAt =
    nonEmpty(metaMap.get('article:published_time')) ??
    nonEmpty(metaMap.get('datepublished')) ??
    nonEmpty(metaMap.get('pubdate')) ??
    nonEmpty(metaMap.get('publishdate')) ??
    nonEmpty(metaMap.get('date')) ??
    nonEmpty(attr(queryOne(document.documentElement ?? document, 'time[datetime]'), 'datetime'));

  // --- 关键词 ---
  const keywordsRaw = nonEmpty(metaMap.get('keywords')) ?? nonEmpty(metaMap.get('news_keywords'));
  if (keywordsRaw) {
    result.keywords = keywordsRaw
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k.length > 0 && k.length <= 80)
      .slice(0, 30);
  }

  // --- canonical ---
  const canonical =
    nonEmpty(attr(queryOne(document.documentElement ?? document, 'link[rel="canonical"]'), 'href')) ??
    nonEmpty(result.og['og:url']) ??
    nonEmpty(url);
  result.canonicalUrl = canonical;

  // --- JSON-LD ---
  result.jsonLd = extractJsonLd(document);
  applyJsonLd(result, result.jsonLd);

  return result;
}

/** 收集页面内全部 JSON-LD 块 (解析失败的跳过) */
function extractJsonLd(document: DomDocument): unknown[] {
  const out: unknown[] = [];
  for (const script of queryAll(document.documentElement ?? document, 'script')) {
    if (attr(script, 'type').toLowerCase() !== 'application/ld+json') continue;
    const raw = script.textContent ?? '';
    if (!raw.trim()) continue;
    const parsed = parseJson<unknown>(raw);
    if (parsed.ok) out.push(parsed.value);
  }
  return out;
}

interface JsonLdRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): JsonLdRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonLdRecord)
    : null;
}

/** 从 JSON-LD 补齐缺失字段 (Article / NewsArticle / BlogPosting / WebPage) */
function applyJsonLd(target: RawMetadata, jsonLd: unknown[]): void {
  const wanted = new Set([
    'article',
    'newsarticle',
    'blogposting',
    'techarticle',
    'report',
    'webpage',
    'website',
  ]);
  for (const entry of jsonLd) {
    const queue: unknown[] = [entry];
    let guard = 0;
    while (queue.length > 0 && guard < 200) {
      guard += 1;
      const item = queue.shift();
      if (Array.isArray(item)) {
        queue.push(...item);
        continue;
      }
      const record = asRecord(item);
      if (!record) continue;
      if ('@graph' in record) queue.push(record['@graph']);

      const typeRaw = record['@type'];
      const types = Array.isArray(typeRaw) ? typeRaw : [typeRaw];
      const matches = types.some(
        (t) => typeof t === 'string' && wanted.has(t.toLowerCase())
      );
      if (!matches) continue;

      if (!target.title) target.title = nonEmpty(asString(record['headline']));
      if (!target.excerpt) target.excerpt = nonEmpty(asString(record['description']));
      if (!target.publishedAt) {
        target.publishedAt =
          nonEmpty(asString(record['datePublished'])) ?? nonEmpty(asString(record['dateCreated']));
      }
      if (!target.author) target.author = asString(record['author']);
      if (!target.siteName) target.siteName = asString(record['publisher']);
      if (!target.canonicalUrl) {
        target.canonicalUrl = nonEmpty(asString(record['url'])) ?? nonEmpty(asString(record['mainEntityOfPage']));
      }
      if (!target.language) target.language = nonEmpty(asString(record['inLanguage']));
      if (!target.keywords) {
        const kw = record['keywords'];
        if (Array.isArray(kw)) {
          const list = kw.filter((k): k is string => typeof k === 'string');
          if (list.length > 0) target.keywords = list;
        } else if (typeof kw === 'string') {
          target.keywords = kw
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean);
        }
      }
    }
  }
}

/** JSON-LD 值 → 字符串 (支持 { name } / [{ name }] 形态) */
function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return nonEmpty(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const s = asString(item);
      if (s) return s;
    }
    return undefined;
  }
  const record = asRecord(value);
  if (record) {
    return nonEmpty(asString(record['name'])) ?? nonEmpty(asString(record['@id']));
  }
  return undefined;
}

/**
 * 可解释的 extractionScore (0-1)。
 *
 * 三个维度加权:
 *   - 正文长度 (log 归一, 600 字符≈0.6, 3000 字符≈1.0)  → 权重 0.5
 *   - 链接密度 (越低越好, >0.6 视为导航页)               → 权重 0.3
 *   - 段落数 (>6 段视为长文)                             → 权重 0.2
 * 再乘以元数据完备度系数 (0.85-1.0)。
 */
export function computeExtractionScore(params: {
  textLength: number;
  linkDensity: number;
  paragraphCount: number;
  metadataCompleteness?: number;
}): number {
  const { textLength, linkDensity, paragraphCount } = params;

  // 正文长度: 200 字符→0.35, 600→0.6, 1500→0.85, 3000+→1
  const lengthScore = clamp01(
    textLength <= 0 ? 0 : Math.log10(1 + textLength / 100) / Math.log10(31)
  );
  // 链接密度: 0→1, 0.3→0.6, 0.6+→0
  const densityScore = clamp01(1 - linkDensity / 0.6);
  // 段落数: 1→0.25, 4→0.7, 8+→1
  const paraScore = clamp01(paragraphCount / 8);

  const raw = 0.5 * lengthScore + 0.3 * densityScore + 0.2 * paraScore;
  const completeness = clamp01(params.metadataCompleteness ?? 0);
  const adjusted = raw * (0.85 + 0.15 * completeness);
  return Math.round(clamp01(adjusted) * 1000) / 1000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** 元数据完备度 (0-1)，用于微调 extractionScore */
export function metadataCompleteness(meta: Partial<ExtractMetadata>): number {
  const checks = [
    Boolean(meta.title),
    Boolean(meta.excerpt),
    Boolean(meta.byline ?? meta.author),
    Boolean(meta.siteName),
    Boolean(meta.language),
    Boolean(meta.publishedAt),
    Boolean(meta.canonicalUrl),
    Boolean(meta.keywords && meta.keywords.length > 0),
  ];
  return checks.filter(Boolean).length / checks.length;
}

/** 词数统计 (CJK 按字计, 其余按空白分词) */
export function countWords(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const latinSource = text.replace(
    /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g,
    ' '
  );
  const latin = latinSource.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
  return cjk + latin;
}

/** 从文本生成 lead 摘要 (首 2 句，最多 maxChars) */
export function leadSummary(text: string, maxSentences = 3, maxChars = 400): string {
  const normalized = collapseWhitespace(text);
  if (!normalized) return '';
  const sentences = normalized.match(/[^.!?。！？\n]+[.!?。！？]*/g) ?? [normalized];
  const picked: string[] = [];
  let length = 0;
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if (picked.length >= maxSentences) break;
    if (length + trimmed.length > maxChars && picked.length > 0) break;
    picked.push(trimmed);
    length += trimmed.length;
  }
  return picked.join(' ');
}

/** 生成完整的 ExtractMetadata */
export function buildMetadata(params: {
  raw: RawMetadata;
  textLength: number;
  linkDensity: number;
  paragraphCount: number;
  extractorUsed: string;
  wordCount: number;
  fallbackTitle?: string;
  excerpt?: string;
}): ExtractMetadata {
  const { raw } = params;
  const base: ExtractMetadata = {
    wordCount: params.wordCount,
    extractionScore: 0,
    extractorUsed: params.extractorUsed,
    og: { ...raw.og },
    jsonLd: [...raw.jsonLd],
  };
  const title = nonEmpty(raw.title) ?? nonEmpty(params.fallbackTitle);
  if (title) base.title = title;
  if (raw.byline) base.byline = raw.byline;
  const excerpt = nonEmpty(raw.excerpt) ?? nonEmpty(params.excerpt);
  if (excerpt) base.excerpt = excerpt;
  if (raw.siteName) base.siteName = raw.siteName;
  if (raw.language) base.language = raw.language;
  if (raw.publishedAt) base.publishedAt = raw.publishedAt;
  if (raw.author) base.author = raw.author;
  if (raw.keywords && raw.keywords.length > 0) base.keywords = raw.keywords;
  if (raw.canonicalUrl) base.canonicalUrl = raw.canonicalUrl;
  base.extractionScore = computeExtractionScore({
    textLength: params.textLength,
    linkDensity: params.linkDensity,
    paragraphCount: params.paragraphCount,
    metadataCompleteness: metadataCompleteness(base),
  });
  return base;
}

/** 空元数据 (错误路径占位) */
export function emptyMetadata(extractorUsed = 'none'): ExtractMetadata {
  return { wordCount: 0, extractionScore: 0, extractorUsed, og: {}, jsonLd: [] };
}

/** 未使用的导出保持 (便于测试构造) */
export const __internal = { extractJsonLd, applyJsonLd, tagNameOf };
