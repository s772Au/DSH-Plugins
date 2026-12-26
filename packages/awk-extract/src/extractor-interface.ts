/**
 * Web_Fetch 内容提取与精炼模块 - 核心接口定义
 * 版本: 1.0.0
 * 包: @awk/extract
 * 基于调研: Readability vs Trafilatura vs jsdom (2026基准), Playwright渲染策略, 流式处理架构
 *
 * 设计原则:
 * - 双端统一核心: 浏览器/Node 共享同一套 TypeScript 接口与核心逻辑
 * - 策略模式: 渲染/提取/序列化均可插拔替换
 * - 资源可控: 显式的内存/时间/大小限制
 * - 可观测性: 全链路计时、诊断、候选评分透出
 */

// ============================================================================
// 核心配置类型
// ============================================================================

/** 渲染策略: 自动检测 / 静态HTML / SPA动态渲染 / 无渲染(仅提取) */
export type RenderStrategy = 'auto' | 'static' | 'spa' | 'none';

/** 页面加载等待状态 */
export type WaitUntilState = 'load' | 'domcontentloaded' | 'networkidle';

/** 支持的提取器 */
export type ExtractorName = 'readability' | 'trafilatura' | 'linkedom-readability' | 'auto';

/** 输出格式 */
export type OutputFormat = 'markdown' | 'text' | 'json' | 'html';

/** 摘要算法 */
export type SummaryAlgorithm = 'textrank' | 'lead' | 'llm';

/** 提取配置主接口 */
export interface ExtractConfig {
  // --- 获取与渲染 ---
  /** 渲染策略 (默认: 'auto') */
  render?: RenderStrategy;
  /** 页面加载等待条件 (默认: 'networkidle' for SPA, 'domcontentloaded' for static) */
  waitUntil?: WaitUntilState;
  /** 关键内容选择器 - 等待这些元素可见后再提取 */
  waitForSelectors?: string | string[];
  /** 是否滚动到底部触发懒加载 (默认: false) */
  scrollToBottom?: boolean;
  /** 最大滚动次数 (默认: 10) */
  maxScrollAttempts?: number;
  /** 自定义等待条件: 页面上下文中执行的函数, 返回 true 表示就绪 */
  customWaitCondition?: string; // JS 代码字符串

  // --- 提取策略 ---
  /** 主提取器 (默认: 'auto' - 根据运行时自动选择) */
  extractor?: ExtractorName;
  /** 兜底提取器链 (按顺序尝试) */
  fallbackExtractors?: ExtractorName[];
  /** 是否启用启发式预清洗 (移除 script/style/nav/footer 等) */
  preClean?: boolean;
  /** 自定义 CSS 选择器黑名单 (额外移除的元素) */
  customBlocklist?: string[];

  // --- 输出格式 ---
  /** 请求的输出格式 (默认: ['markdown', 'json']) */
  formats?: OutputFormat[];
  /** Markdown 方言配置 */
  markdownOptions?: MarkdownOptions;

  // --- 资源控制 ---
  /** 最大 HTML 字节数 (默认: 10MB, 超过截断或拒绝) */
  maxHtmlSize?: number;
  /** 最大处理时间毫秒数 (默认: 30000) */
  maxProcessingTime?: number;
  /** 内存限制 MB (默认: 100) */
  memoryLimit?: number;

  // --- 流式处理 (v0.2) ---
  /** 是否启用流式模式 (默认: false) */
  streaming?: boolean;
  /** 流式分块大小字节数 (默认: 64KB) */
  chunkSize?: number;
  /** 流式模式下是否增量输出 (默认: false - 完整提取后输出) */
  incrementalOutput?: boolean;

  // --- 精炼选项 ---
  /** 是否生成摘要 (默认: false, v0.2 支持) */
  generateSummary?: boolean;
  /** 摘要最大句子数 (默认: 3) */
  summaryMaxSentences?: number;
  /** 摘要算法 (默认: 'textrank') */
  summaryAlgorithm?: SummaryAlgorithm;
  /** 是否提取结构化元数据 (默认: true) */
  extractMetadata?: boolean;
  /** 是否进行语言检测 (默认: true) */
  languageDetection?: boolean;
  /** 是否提取评论区内容 (默认: false) */
  includeComments?: boolean;
  /** 是否提取图片信息 (默认: true) */
  includeImages?: boolean;
  /** 是否提取表格 (默认: true) */
  includeTables?: boolean;
  /** 是否提取链接 (默认: false) */
  includeLinks?: boolean;

  // --- 缓存与诊断 ---
  /** 缓存键 (可选, 用于缓存提取结果) */
  cacheKey?: string;
  /** 是否返回诊断信息 (默认: true) */
  includeDiagnostics?: boolean;
}

/** Markdown 输出选项 */
export interface MarkdownOptions {
  /** 使用 GFM 表格 (默认: true) */
  gfmTables?: boolean;
  /** 任务列表 (默认: true) */
  taskLists?: boolean;
  /** 删除线 (默认: true) */
  strikethrough?: boolean;
  /** 代码块高亮 (默认: true) */
  codeBlocks?: boolean;
  /** 标题风格: 'atx' (#) | 'setext' (===) (默认: 'atx') */
  headingStyle?: 'atx' | 'setext';
  /** 链接引用风格 (默认: false) */
  referenceLinks?: boolean;
  /** 自定义 Turndown 规则 */
  customRules?: TurndownRule[];
}

/** Turndown 自定义规则 */
export interface TurndownRule {
  filter: string | string[] | ((node: Node) => boolean);
  replacement: (content: string, node: Node) => string;
  type?: 'block' | 'inline';
}

// ============================================================================
// 结果数据模型
// ============================================================================

/** 提取结果主接口 */
export interface ExtractResult {
  // 核心内容 (至少包含一种格式)
  title: string;
  content: string;                    // 主格式内容 (通常是 markdown)
  markdown?: string;
  text?: string;
  html?: string;                      // 精简语义 HTML (article 节点)

  // 结构化元数据
  metadata: ExtractMetadata;

  // 完整结构化 JSON (当 formats 包含 'json' 时)
  json?: StructuredContent;

  // 性能指标
  timing: ExtractTiming;

  // 诊断信息
  diagnostics?: ExtractDiagnostics;
}

/** 结构化元数据 */
export interface ExtractMetadata {
  /** 作者/署名 */
  byline?: string;
  /** 自动摘要/导语 */
  excerpt?: string;
  /** 站点名称 */
  siteName?: string;
  /** 检测到的语言 (ISO 639-1) */
  language?: string;
  /** 发布日期 (ISO 8601) */
  date?: string;
  /** 作者 */
  author?: string;
  /** 关键词 */
  keywords?: string[];
  /** 字数统计 */
  wordCount: number;
  /** 提取质量置信度 0-1 */
  extractionScore: number;
  /** 实际使用的提取器名称 */
  extractorUsed: string;
  /** 规范化 URL */
  canonicalUrl?: string;
  /** OpenGraph / JSON-LD 原始元数据 */
  rawMetadata?: Record<string, unknown>;
  /** 评论数据 (如果启用) */
  comments?: CommentData[];
  /** 图片数据 (如果启用) */
  images?: ImageData[];
}

/** 结构化内容模型 (用于 JSON 输出) */
export interface StructuredContent {
  title: string;
  content: string;                    // Markdown 格式正文
  metadata: ExtractMetadata;
  /** 语义内容块序列 */
  structure: ContentBlock[];
}

/** 语义内容块 */
export interface ContentBlock {
  /** 块类型 */
  type: 'heading' | 'paragraph' | 'code' | 'table' | 'list' | 'quote' | 'image' | 'hr' | 'html';
  /** 标题层级 (1-6, 仅 heading) */
  level?: number;
  /** 块内容 (文本或 Markdown) */
  content: string;
  /** 代码块语言 */
  language?: string;
  /** 列表类型 (仅 list) */
  listType?: 'ordered' | 'unordered' | 'task';
  /** 表格数据 (仅 table) */
  tableData?: TableData;
  /** 图片信息 (仅 image) */
  imageData?: ImageData;
  /** 额外属性 */
  attrs?: Record<string, string>;
  /** 源 HTML 片段 (仅 html 类型) */
  rawHtml?: string;
}

/** 表格结构化数据 */
export interface TableData {
  headers: string[];
  rows: string[][];
  alignments?: ('left' | 'center' | 'right' | null)[];
}

/** 图片数据 */
export interface ImageData {
  src: string;
  alt?: string;
  title?: string;
  width?: number;
  height?: number;
  /** 是否为主要内容图片 */
  isMainContent?: boolean;
}

/** 评论数据 */
export interface CommentData {
  author: string;
  content: string;
  date?: string;
  votes?: number;
  replies?: CommentData[];
}

/** 性能计时 */
export interface ExtractTiming {
  /** 网络获取耗时 */
  fetch: number;
  /** 渲染耗时 (含 Playwright) */
  render: number;
  /** 内容提取耗时 */
  extract: number;
  /** 精炼/后处理耗时 */
  refine: number;
  /** 序列化耗时 */
  serialize: number;
  /** 总耗时 */
  total: number;
}

/** 诊断信息 */
export interface ExtractDiagnostics {
  /** 原始 HTML 字节数 */
  htmlSize: number;
  /** DOM 节点数 */
  domNodeCount: number;
  /** 是否被截断 */
  truncated: boolean;
  /** 截断原因 */
  truncationReason?: 'size' | 'time' | 'memory';
  /** 警告信息 */
  warnings: string[];
  /** 提取器候选评分 (用于调试) */
  candidateScores?: CandidateScore[];
  /** 使用的渲染策略 */
  renderStrategyUsed: RenderStrategy;
}

/** 候选节点评分 */
export interface CandidateScore {
  selector: string;
  score: number;
  textLength: number;
  linkDensity: number;
  classWeight: number;
  tagName: string;
}

// ============================================================================
// 渲染策略配置
// ============================================================================

/** Playwright 浏览器池配置 */
export interface BrowserPoolConfig {
  /** 最大并发浏览器实例数 */
  maxBrowsers: number;
  /** 每浏览器最大页面数 */
  maxPagesPerBrowser: number;
  /** 空闲超时回收 (毫秒) */
  idleTimeout: number;
  /** 浏览器启动参数 */
  launchOptions?: Record<string, unknown>;
  /** 默认视口 */
  defaultViewport?: { width: number; height: number };
  /** 用户代理 */
  userAgent?: string;
  /** 是否启用无头模式 */
  headless?: boolean;
}

/** 单次渲染配置 */
export interface RenderConfig {
  /** 等待策略 */
  waitUntil: WaitUntilState;
  /** 额外等待选择器 */
  waitForSelectors?: string[];
  /** 自定义等待脚本 */
  customWaitScript?: string;
  /** 是否滚动加载 */
  scrollToBottom?: boolean;
  /** 最大滚动等待时间 */
  maxScrollWait?: number;
  /** 网络空闲超时 */
  networkIdleTimeout?: number;
  /** 导航超时 */
  navigationTimeout?: number;
  /** 资源拦截规则 (阻止图片/字体/追踪等) */
  resourceBlocking?: ResourceBlockRule[];
}

/** 资源拦截规则 */
export interface ResourceBlockRule {
  /** 资源类型 */
  resourceType: 'image' | 'stylesheet' | 'font' | 'script' | 'media' | 'other';
  /** URL 匹配模式 (glob 或 regex) */
  urlPattern?: string;
  /** 动作: 'block' | 'allow' */
  action: 'block' | 'allow';
}

/** 渲染策略决策上下文 */
export interface RenderDecisionContext {
  url: string;
  html?: string;                      // 预获取的 HTML (用于静态分析)
  contentType?: string;
  /** 检测到的 SPA 框架标记 */
  spaIndicators?: SpaIndicator[];
  /** 页面复杂度估算 */
  complexityScore?: number;
}

/** SPA 框架检测指标 */
export interface SpaIndicator {
  framework: 'react' | 'vue' | 'angular' | 'next' | 'nuxt' | 'svelte' | 'unknown';
  confidence: number;
  evidence: string[];                 // 检测到的特征: __NEXT_DATA__, data-reactroot, etc.
}

// ============================================================================
// 流式处理接口 (v0.2 预留)
// ============================================================================

/** 流式提取事件 */
export interface StreamExtractEvent {
  type: 'start' | 'chunk' | 'candidate' | 'complete' | 'error';
  data?: StreamChunkData | CandidateScore | ExtractResult | Error;
  progress?: number;                  // 0-100
}

/** 流式分块数据 */
export interface StreamChunkData {
  chunkIndex: number;
  htmlChunk: string;
  partialResult?: Partial<ExtractResult>;
}

/** 流式提取器接口 */
export interface IStreamExtractor {
  /** 开始流式提取 */
  extractStream(
    htmlStream: AsyncIterable<string>,
    config: ExtractConfig
  ): AsyncIterable<StreamExtractEvent>;

  /** 取消进行中的提取 */
  cancel(): Promise<void>;
}

// ============================================================================
// 提取器核心接口
// ============================================================================

/** 统一提取器接口 */
export interface IContentExtractor {
  /** 提取器名称 */
  readonly name: ExtractorName;
  /** 支持的运行时环境 */
  readonly supportedRuntimes: ('browser' | 'node' | 'deno' | 'python')[];

  /** 执行提取 */
  extract(html: string, config: ExtractConfig): Promise<ExtractResult>;

  /** 流式提取 (可选实现, v0.2) */
  extractStream?: (htmlStream: AsyncIterable<string>, config: ExtractConfig) => AsyncIterable<StreamExtractEvent>;

  /** 预检查: 是否适合处理该 HTML */
  canHandle(html: string, context?: RenderDecisionContext): Promise<boolean>;

  /** 获取提取器版本信息 */
  getVersion(): string;
}

/** 提取器工厂 */
export interface IExtractorFactory {
  /** 获取或创建提取器实例 */
  getExtractor(name: ExtractorName, runtime: 'browser' | 'node'): Promise<IContentExtractor>;

  /** 根据上下文自动选择最佳提取器 */
  selectBestExtractor(context: RenderDecisionContext): Promise<ExtractorName>;

  /** 注册自定义提取器 */
  registerExtractor(name: string, extractor: IContentExtractor): void;
}

// ============================================================================
// 处理流水线接口
// ============================================================================

/** 流水线阶段 */
export type PipelineStage =
  | 'fetch'
  | 'render'
  | 'preprocess'
  | 'extract'
  | 'refine'
  | 'serialize'
  | 'complete';

/** 流水线上下文 */
export interface PipelineContext {
  config: Required<ExtractConfig>;
  url: string;
  html?: string;
  renderedHtml?: string;
  dom?: Document;                     // 浏览器环境
  parse5Document?: any;               // parse5 AST
  extractResult?: ExtractResult;
  timing: Partial<ExtractTiming>;
  errors: PipelineError[];
  warnings: string[];
}

/** 流水线错误 */
export interface PipelineError {
  stage: PipelineStage;
  code: string;
  message: string;
  recoverable: boolean;
  originalError?: Error;
}

/** 流水线阶段处理器 */
export interface IPipelineStageHandler {
  readonly stage: PipelineStage;
  readonly name: string;

  /** 执行阶段 */
  execute(context: PipelineContext): Promise<PipelineContext>;

  /** 是否可跳过 */
  canSkip(context: PipelineContext): boolean;

  /** 错误恢复策略 */
  onError(context: PipelineContext, error: Error): Promise<PipelineContext | 'retry' | 'skip' | 'abort'>;
}

/** 完整流水线接口 */
export interface IExtractionPipeline {
  /** 执行完整提取流程 */
  run(url: string, config?: Partial<ExtractConfig>): Promise<ExtractResult>;

  /** 流式执行 (v0.2) */
  runStream(url: string, config?: Partial<ExtractConfig>): AsyncIterable<StreamExtractEvent>;

  /** 从已有 HTML 执行 (跳过获取/渲染) */
  runFromHtml(html: string, config?: Partial<ExtractConfig>): Promise<ExtractResult>;

  /** 添加自定义阶段 */
  addStage(handler: IPipelineStageHandler): void;

  /** 移除阶段 */
  removeStage(stage: PipelineStage): void;
}

// ============================================================================
// 缓存接口
// ============================================================================

/** 缓存条目 */
export interface CacheEntry {
  key: string;
  result: ExtractResult;
  createdAt: number;
  expiresAt: number;
  accessCount: number;
}

/** 缓存存储接口 */
export interface ICacheStore {
  get(key: string): Promise<CacheEntry | null>;
  set(entry: CacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  /** 清理过期条目 */
  prune(): Promise<number>;
}

// ============================================================================
// 默认配置常量
// ============================================================================

export const DEFAULT_CONFIG: Required<ExtractConfig> = {
  render: 'auto',
  waitUntil: 'networkidle',
  waitForSelectors: [],
  scrollToBottom: false,
  maxScrollAttempts: 10,
  customWaitCondition: '',
  extractor: 'auto',
  fallbackExtractors: ['readability', 'trafilatura'],
  preClean: true,
  customBlocklist: [],
  formats: ['markdown', 'json'],
  markdownOptions: {
    gfmTables: true,
    taskLists: true,
    strikethrough: true,
    codeBlocks: true,
    headingStyle: 'atx',
    referenceLinks: false,
    customRules: [],
  },
  maxHtmlSize: 10 * 1024 * 1024,      // 10MB
  maxProcessingTime: 30000,            // 30s
  memoryLimit: 100,                    // 100MB
  streaming: false,
  chunkSize: 64 * 1024,                // 64KB
  incrementalOutput: false,
  generateSummary: false,
  summaryMaxSentences: 3,
  summaryAlgorithm: 'textrank',
  extractMetadata: true,
  languageDetection: true,
  includeComments: false,
  includeImages: true,
  includeTables: true,
  includeLinks: false,
  cacheKey: '',
  includeDiagnostics: true,
};

export const DEFAULT_BROWSER_POOL_CONFIG: BrowserPoolConfig = {
  maxBrowsers: 4,
  maxPagesPerBrowser: 10,
  idleTimeout: 5 * 60 * 1000,          // 5分钟
  launchOptions: {},
  defaultViewport: { width: 1280, height: 720 },
  headless: true,
};

export const DEFAULT_RENDER_CONFIG: RenderConfig = {
  waitUntil: 'networkidle',
  waitForSelectors: [],
  scrollToBottom: false,
  maxScrollWait: 10000,
  networkIdleTimeout: 5000,
  navigationTimeout: 30000,
  resourceBlocking: [
    { resourceType: 'image', action: 'block' },
    { resourceType: 'font', action: 'block' },
    { resourceType: 'stylesheet', action: 'allow' },  // 保留CSS用于可见性判断
    { resourceType: 'script', action: 'allow' },      // 必须允许JS执行
    { resourceType: 'media', action: 'block' },
    { resourceType: 'other', action: 'block' },
  ],
};

// ============================================================================
// 工厂函数类型
// ============================================================================

/** 创建提取管道 */
export type CreatePipelineFn = (options?: {
  browserPool?: BrowserPoolConfig;
  cacheStore?: ICacheStore;
  customStages?: IPipelineStageHandler[];
}) => Promise<IExtractionPipeline>;

/** 创建提取器工厂 */
export type CreateExtractorFactoryFn = (runtime: 'browser' | 'node') => Promise<IExtractorFactory>;

/**
 * 说明: 本文件仅包含类型与常量声明。
 * 类型不能出现在运行时对象字面量中，因此这里不提供 default 导出 —
 * 公共出口见 `src/index.ts` (契约 §5 的权威签名)，常量请按名导入:
 *   import { DEFAULT_CONFIG, DEFAULT_BROWSER_POOL_CONFIG } from './extractor-interface.js';
 */
