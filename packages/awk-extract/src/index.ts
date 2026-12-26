/**
 * @awk/extract — 公共出口 (barrel)。
 *
 * 契约 §5 的全部签名由此导出。
 *
 * @example
 * ```ts
 * import { createPipeline } from '@awk/extract';
 *
 * const pipeline = createPipeline();
 * const result = await pipeline.run('https://example.com/article');
 * if (result.ok) console.log(result.value.markdown);
 * await pipeline.close();
 * ```
 */

// --- 类型 (契约 §5) ---
export type {
  RenderStrategy,
  OutputFormat,
  WaitUntilState,
  ExtractorSelector,
  ExtractConfig,
  ExtractMetadata,
  ContentBlock,
  TableData,
  ImageData,
  ExtractTiming,
  ExtractDiagnostics,
  ExtractResult,
  IExtractor,
  IHtmlFetcher,
  IExtractionPipeline,
  ICache,
  SpaDetectionResult,
  MarkdownOptions,
  BrowserPoolOptions,
  SecurityGateLike,
  SecurityGateConfig,
  InjectionScanResultLike,
  InjectionFindingLike,
} from './types.js';

export {
  DEFAULT_EXTRACT_CONFIG,
  DEFAULT_BROWSER_POOL,
  DEFAULT_BLOCKED_RESOURCES,
  MIN_CONTENT_CHARS,
  NOISE_SELECTORS,
} from './types.js';

// --- 提取器 ---
export {
  createReadabilityExtractor,
  readabilityExtract,
  type ReadabilityExtractorOptions,
} from './extractors/readability.js';
export {
  createFallbackExtractor,
  selectBestCandidate,
  scoreCandidates,
  type FallbackExtractorOptions,
} from './extractors/fallback.js';

// --- 序列化 ---
export {
  toMarkdown,
  toPlainText,
  toBlocks,
  blocksToMarkdown,
  blocksToHtml,
  createTurndown,
  absolutizeHtml,
} from './serializers/markdown.js';

// --- 抓取器 ---
export { createHttpFetcher, type HttpFetcherOptions } from './fetchers/http.js';
export {
  createPlaywrightFetcher,
  isPlaywrightAvailable,
  resetPlaywrightLoaderForTest,
  type PlaywrightFetcher,
  type PlaywrightFetcherOptions,
} from './fetchers/playwright.js';

// --- SPA 检测 ---
export { detectSpa, shouldRender, visibleTextLength } from './spa-detect.js';

// --- 流水线 ---
export {
  createPipeline,
  extractFromHtml,
  extractUrl,
  type PipelineOptions,
} from './pipeline.js';

// --- 运行时配置校验 (zod) ---
// The four validators must be re-exported here: `package.json` exposes only "."
// on this package, so a deep import of `config-schema.js` is rejected by Node's
// ESM resolver (`ERR_PACKAGE_PATH_NOT_EXPORTED`). Without these names the whole
// module — including AWK_* environment-variable support — is unreachable.
export {
  ExtractConfigSchema,
  OutputFormatSchema,
  RenderStrategySchema,
  WaitUntilStateSchema,
  schemas,
  validateExtractConfig,
  safeValidateExtractConfig,
  safeValidateExtractResult,
  configFromEnv,
  StrictExtractConfigSchema,
  ExtractorSelectorSchema,
  SecurityGateConfigSchema,
  ExtractResultSchema,
  SpaDetectionResultSchema,
} from './config-schema.js';
export type { ExtractConfigInput, ExtractConfigParsed } from './config-schema.js';
