/**
 * @awk/extract — 公共类型 (契约第 5 节权威定义)
 *
 * 本文件的签名以 CONTRACT.md §5 为准；`extractor-interface.ts` 中的扩展类型
 * 仅作为内部实现细节，不进入公共契约面。
 */

import type { AwkResult } from '@awk/core';

// ============================================================================
// 渲染 / 输出策略
// ============================================================================

/** 渲染策略: 自动检测 / 静态 HTML / SPA 动态渲染 / 无渲染 */
export type RenderStrategy = 'auto' | 'static' | 'spa' | 'none';

/** 输出格式 */
export type OutputFormat = 'markdown' | 'text' | 'json' | 'html';

/** 页面加载等待状态 */
export type WaitUntilState = 'load' | 'domcontentloaded' | 'networkidle';

/** 提取器选择 */
export type ExtractorSelector = 'readability' | 'linkedom' | 'auto';

// ============================================================================
// 安全网关 (结构化类型 — 避免对 @awk/security 的硬依赖)
// ============================================================================

/** 注入检测发现项 (与 @awk/security 的 InjectionFinding 结构兼容) */
export interface InjectionFindingLike {
  rule: string;
  severity: string;
  excerpt: string;
  offset: number;
}

/** 注入检测结果 (与 @awk/security 的 InjectionScanResult 结构兼容) */
export interface InjectionScanResultLike {
  severity: 'none' | 'low' | 'medium' | 'high';
  score: number;
  findings: InjectionFindingLike[];
  /** 已中和的文本 */
  sanitizedText: string;
}

/** 安全网关配置 (透传语义，与 @awk/security.SecurityGateConfig 兼容) */
export interface SecurityGateConfig {
  ssrf?: Record<string, unknown>;
  size?: Record<string, unknown>;
  injection?: { blockSeverity?: string; sanitize?: boolean };
  audit?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * 最小安全网关接口 (duck-typed)。
 * `@awk/security` 的 `SecurityGate` 可结构化赋值给本接口 —
 * 本包不 import `@awk/security`，保持自足。
 */
export interface SecurityGateLike {
  /** 完整校验: URL → SSRF → headers → 流大小 */
  checkRequest?(
    url: string,
    signal?: AbortSignal
  ): Promise<AwkResult<{ url: string; resolvedIps: string[] }>>;
  /** 校验响应头 / 状态码 (可选) */
  checkResponse?(
    url: string,
    headers: Record<string, string>,
    status: number
  ): AwkResult<void>;
  /** 处理正文文本: 注入检测 + 包裹 */
  processText?(
    text: string,
    meta?: { url?: string }
  ): { text: string; injection?: InjectionScanResultLike };
}

// ============================================================================
// 配置
// ============================================================================

/** 提取配置 (契约 §5) */
export interface ExtractConfig {
  /** 渲染策略, 默认 'auto' */
  render?: RenderStrategy;
  /** 页面加载等待条件, 默认 'domcontentloaded' */
  waitUntil?: WaitUntilState;
  /** 关键内容选择器 — 等待这些元素出现/可见 */
  waitForSelectors?: string[];
  /** 等待选择器的单独超时（毫秒）；省略时沿用请求超时 */
  waitForSelectorsTimeoutMs?: number;
  /** 是否滚动到底部触发懒加载 */
  scrollToBottom?: boolean;
  /** 提取器, 默认 'auto' */
  extractor?: ExtractorSelector;
  /** 输出格式, 默认 ['markdown','json'] */
  formats?: OutputFormat[];
  /** 最大 HTML 字节数, 默认 10MB */
  maxHtmlBytes?: number;
  /** 超时毫秒数, 默认 30000 */
  timeoutMs?: number;
  /**
   * Proxy every request of this extract through.
   *
   * `http://`, `socks5://`, and `socks5h://` endpoints are all supported
   * (`@awk/core`'s `createProxyFetch` dials them). The playwright fetcher binds
   * it at browser launch, so a per-request change only takes effect for the
   * static (HTTP) path; the rendered path uses the pipeline's proxy.
   */
  proxy?: { server: string; username?: string; password?: string };
  /** 是否生成摘要, 默认 false */
  generateSummary?: boolean;
  /** 是否提取元数据, 默认 true */
  extractMetadata?: boolean;
  /** 是否包含链接, 默认 false */
  includeLinks?: boolean;
  /** 是否包含图片, 默认 true */
  includeImages?: boolean;
  /** 安全配置 (透传给安全网关) */
  security?: SecurityGateConfig;
  /** 取消信号 */
  signal?: AbortSignal;
  /** 注入的安全网关 (运行时; 便于测试与结构化注入) */
  securityGate?: SecurityGateLike;
}

// ============================================================================
// 结果模型
// ============================================================================

/** 提取元数据 (契约 §5) */
export interface ExtractMetadata {
  title?: string;
  byline?: string;
  excerpt?: string;
  siteName?: string;
  language?: string;
  publishedAt?: string;
  author?: string;
  keywords?: string[];
  canonicalUrl?: string;
  /** 正文字数 */
  wordCount: number;
  /** 提取质量评分 0-1 */
  extractionScore: number;
  /** 实际使用的提取器名称 */
  extractorUsed: string;
  /** OpenGraph / meta 原始键值 */
  og?: Record<string, string>;
  /** JSON-LD 数据块 */
  jsonLd?: unknown[];
}

/** 表格结构化数据 */
export interface TableData {
  headers: string[];
  rows: string[][];
}

/** 图片数据 */
export interface ImageData {
  src: string;
  alt?: string;
}

/** 语义内容块 (契约 §5) */
export interface ContentBlock {
  type: 'heading' | 'paragraph' | 'code' | 'table' | 'list' | 'quote' | 'image' | 'hr';
  level?: number;
  content: string;
  language?: string;
  listType?: 'ordered' | 'unordered' | 'task';
  tableData?: { headers: string[]; rows: string[][] };
  imageData?: { src: string; alt?: string };
}

/** 计时 (契约 §5) */
export interface ExtractTiming {
  fetchMs: number;
  renderMs: number;
  extractMs: number;
  totalMs: number;
}

/** 诊断 (契约 §5) */
export interface ExtractDiagnostics {
  htmlBytes: number;
  truncated: boolean;
  renderStrategyUsed: RenderStrategy;
  warnings: string[];
  injection?: InjectionScanResultLike;
  /** SPA 检测证据 (诊断用) */
  spaEvidence?: string[];
  /** 实际尝试的提取器链 (诊断用) */
  extractorChain?: string[];
  /** 剔除的广告/导航选择器计数 (诊断用) */
  removedNodes?: number;
  /** DOM 节点总数 (诊断用) */
  domNodes?: number;
  /**
   * 安全网关生成的「不可信内容包裹」文本。
   * `content` 保持干净正文；需要喂给 LLM 的调用方可改用此字段。
   */
  untrustedText?: string;
}

/** 提取结果 (契约 §5) */
export interface ExtractResult {
  url: string;
  title: string;
  /** 主格式内容 (markdown) */
  content: string;
  markdown?: string;
  text?: string;
  html?: string;
  metadata: ExtractMetadata;
  structure?: ContentBlock[];
  /**
   * Structured JSON view of this extraction, filled when the caller asked for
   * the `json` output format: for a JSON response it is the parsed body, for an
   * HTML page it is `{ title, url, metadata, structure }`.
   */
  json?: unknown;
  timing: ExtractTiming;
  diagnostics: ExtractDiagnostics;
}

// ============================================================================
// 可插拔策略接口
// ============================================================================

/** 提取器策略接口 (契约 §5) */
export interface IExtractor {
  readonly name: string;
  extract(
    html: string,
    url: string,
    config: ExtractConfig
  ): Promise<AwkResult<ExtractResult>>;
  canHandle(html: string): boolean;
}

/** HTML 获取器策略接口 (契约 §5) */
export interface IHtmlFetcher {
  readonly name: string;
  fetch(
    url: string,
    config: ExtractConfig
  ): Promise<AwkResult<{ html: string; status: number; headers: Record<string, string> }>>;
}

/** 缓存接口 (契约 §5 中 createPipeline 的 cache 选项) */
export interface ICache {
  get(key: string): AwkResult<ExtractResult | null> | ExtractResult | null;
  set(key: string, value: ExtractResult): void;
}

/** 提取流水线 (契约 §5) */
export interface IExtractionPipeline {
  run(url: string, config?: Partial<ExtractConfig>): Promise<AwkResult<ExtractResult>>;
  runFromHtml(
    html: string,
    url: string,
    config?: Partial<ExtractConfig>
  ): Promise<AwkResult<ExtractResult>>;
  close(): Promise<void>;
}

/** SPA 检测结果 (契约 §5) */
export interface SpaDetectionResult {
  isSpa: boolean;
  confidence: number;
  evidence: string[];
}

/** 序列化选项 */
export interface MarkdownOptions {
  /** GFM 扩展 (表格/删除线/任务列表), 默认 true */
  gfm?: boolean;
  /** 相对链接基准 URL */
  baseUrl?: string;
}

/** 浏览器池配置 */
export interface BrowserPoolOptions {
  maxBrowsers?: number;
  maxPagesPerBrowser?: number;
  idleMs?: number;
}

// ============================================================================
// 默认值 (契约 §5)
// ============================================================================

export const DEFAULT_EXTRACT_CONFIG: Required<
  Pick<
    ExtractConfig,
    | 'render'
    | 'waitUntil'
    | 'extractor'
    | 'formats'
    | 'maxHtmlBytes'
    | 'timeoutMs'
    | 'generateSummary'
    | 'extractMetadata'
    | 'includeLinks'
    | 'includeImages'
  >
> = {
  render: 'auto',
  waitUntil: 'domcontentloaded',
  extractor: 'auto',
  formats: ['markdown', 'json'],
  maxHtmlBytes: 10 * 1024 * 1024,
  timeoutMs: 30_000,
  generateSummary: false,
  extractMetadata: true,
  includeLinks: false,
  includeImages: true,
};

/** 默认浏览器池 */
export const DEFAULT_BROWSER_POOL: Required<BrowserPoolOptions> = {
  maxBrowsers: 2,
  maxPagesPerBrowser: 4,
  idleMs: 60_000,
};

/** 视为"正文过短"的阈值 (契约 §5 行为要求 1) */
export const MIN_CONTENT_CHARS = 200;

/** 默认资源拦截类型 */
export const DEFAULT_BLOCKED_RESOURCES = ['image', 'font', 'media'] as const;

/** 广告/导航/噪音块选择器 (契约 §5 行为要求 6) */
export const NOISE_SELECTORS: readonly string[] = [
  'script',
  'style',
  'noscript',
  'iframe',
  'svg',
  'canvas',
  'template',
  'nav',
  'footer',
  'aside',
  'header',
  'form',
  'button',
  'object',
  'embed',
  '.ad',
  '.ads',
  '.advert',
  '.advertisement',
  '.advertising',
  '.adsbygoogle',
  '.sponsored',
  '.promo',
  '.sidebar',
  '.side-bar',
  '.comment',
  '.comments',
  '.comment-list',
  '.disqus',
  '.social',
  '.share',
  '.sharing',
  '.newsletter',
  '.subscribe',
  '.cookie',
  '.cookies',
  '.cookie-banner',
  '.gdpr',
  '.popup',
  '.modal',
  '.overlay',
  '.breadcrumb',
  '.breadcrumbs',
  '.pagination',
  '.pager',
  '.related',
  '.related-posts',
  '.recommend',
  '.recommended',
  '.tags',
  '.tag-list',
  '.menu',
  '.navbar',
  '.site-header',
  '.site-footer',
  '.site-nav',
  '.main-nav',
  '.top-bar',
  '.bottom-bar',
  '#header',
  '#footer',
  '#nav',
  '#navbar',
  '#sidebar',
  '#comments',
  '#disqus_thread',
  '#advertisement',
  '.toolbar',
  '.skip-link',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="complementary"]',
  '[role="search"]',
  '[aria-hidden="true"]',
];
