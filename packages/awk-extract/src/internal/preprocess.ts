/**
 * @awk/extract — 内部: 预处理 (噪音剔除)。
 *
 * 契约 §5 行为要求 6:
 *   移除 script/style/noscript/iframe/nav/footer/aside 及常见广告 class
 *   (.ad, .ads, .sidebar, .comment)。
 */

import { NOISE_SELECTORS } from '../types.js';
import {
  countNodes,
  parseDocument,
  removeNoise,
  serializeDocument,
  type DomDocument,
  type DomElement,
} from './dom.js';

export interface PreprocessResult {
  /** 清洗后的完整 HTML 文档 (保留 <html>/<head>/<body> 结构) */
  html: string;
  /** 移除的节点数 */
  removed: number;
  /** 清洗前 DOM 节点数 */
  nodeCount: number;
}

/**
 * 清洗 HTML: 去脚本/样式/导航/页脚/侧栏/广告。
 * 解析失败时原样返回 (不抛异常)。
 */
export function preprocessHtml(
  html: string,
  extraSelectors: readonly string[] = [],
  preferNative = false
): PreprocessResult {
  try {
    const { document } = parseDocument(html, preferNative);
    const root = document.documentElement ?? (document as DomElement);
    const nodeCount = countNodes(root);
    const removed = removeNoise(root, [...NOISE_SELECTORS, ...extraSelectors]);
    // Return a COMPLETE document, not `root.innerHTML`: the latter starts with
    // `<head>` and, when re-parsed, leaves `<body>` empty (linkedom hoists the
    // head content out of the body). Downstream extractors rely on document.body.
    const cleaned = serializeDocument(document, html);
    return { html: cleaned, removed, nodeCount };
  } catch {
    return { html, removed: 0, nodeCount: 0 };
  }
}

/** 在已有 DOM 上执行清洗 (避免重复解析) */
export function preprocessDocument(
  document: DomDocument,
  extraSelectors: readonly string[] = []
): { removed: number; html: string } {
  const root = document.documentElement ?? (document as DomElement);
  const removed = removeNoise(root, [...NOISE_SELECTORS, ...extraSelectors]);
  return { removed, html: root.innerHTML ?? '' };
}
