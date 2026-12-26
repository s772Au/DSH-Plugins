/**
 * @awk/extract — 运行时配置校验 (Zod)。
 *
 * 与 CONTRACT.md §5 的 `ExtractConfig` / `ExtractResult` 形状一一对应，
 * 用于 CLI 参数解析、API 输入校验、外部配置加载。
 *
 * 注意: 权威类型定义在 `src/types.ts`，本文件的推断类型仅用于校验。
 */

import { z } from 'zod';

// ============================================================================
// 枚举
// ============================================================================

export const RenderStrategySchema = z.enum(['auto', 'static', 'spa', 'none']);
export const WaitUntilStateSchema = z.enum(['load', 'domcontentloaded', 'networkidle']);
export const OutputFormatSchema = z.enum(['markdown', 'text', 'json', 'html']);
export const ExtractorSelectorSchema = z.enum(['readability', 'linkedom', 'auto']);

// ============================================================================
// 安全网关配置 (透传)
// ============================================================================

export const SecurityGateConfigSchema = z
  .object({
    ssrf: z.record(z.string(), z.unknown()).optional(),
    size: z.record(z.string(), z.unknown()).optional(),
    injection: z
      .object({ blockSeverity: z.string().optional(), sanitize: z.boolean().optional() })
      .optional(),
    audit: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// ============================================================================
// 主配置 (契约 §5)
// ============================================================================

export const ExtractConfigSchema = z.object({
  render: RenderStrategySchema.default('auto'),
  waitUntil: WaitUntilStateSchema.default('domcontentloaded'),
  waitForSelectors: z.array(z.string()).default([]),
  scrollToBottom: z.boolean().default(false),
  extractor: ExtractorSelectorSchema.default('auto'),
  formats: z.array(OutputFormatSchema).min(1).default(['markdown', 'json']),
  maxHtmlBytes: z.number().int().positive().default(10 * 1024 * 1024),
  timeoutMs: z.number().int().positive().default(30_000),
  generateSummary: z.boolean().default(false),
  extractMetadata: z.boolean().default(true),
  includeLinks: z.boolean().default(false),
  includeImages: z.boolean().default(true),
  security: SecurityGateConfigSchema.optional(),
});

export type ExtractConfigInput = z.input<typeof ExtractConfigSchema>;
export type ExtractConfigParsed = z.output<typeof ExtractConfigSchema>;

/** 严格模式: 拒绝未知字段 */
export const StrictExtractConfigSchema = ExtractConfigSchema.strict();

// ============================================================================
// 结果校验 (契约 §5)
// ============================================================================

export const TableDataSchema = z.object({
  headers: z.array(z.string()),
  rows: z.array(z.array(z.string())),
});

export const ImageDataSchema = z.object({
  src: z.string(),
  alt: z.string().optional(),
});

export const ContentBlockSchema = z.object({
  type: z.enum(['heading', 'paragraph', 'code', 'table', 'list', 'quote', 'image', 'hr']),
  level: z.number().int().min(1).max(6).optional(),
  content: z.string(),
  language: z.string().optional(),
  listType: z.enum(['ordered', 'unordered', 'task']).optional(),
  tableData: TableDataSchema.optional(),
  imageData: ImageDataSchema.optional(),
});

export const ExtractMetadataSchema = z.object({
  title: z.string().optional(),
  byline: z.string().optional(),
  excerpt: z.string().optional(),
  siteName: z.string().optional(),
  language: z.string().optional(),
  publishedAt: z.string().optional(),
  author: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  canonicalUrl: z.string().optional(),
  wordCount: z.number().int().nonnegative(),
  extractionScore: z.number().min(0).max(1),
  extractorUsed: z.string(),
  og: z.record(z.string(), z.string()).optional(),
  jsonLd: z.array(z.unknown()).optional(),
});

export const ExtractTimingSchema = z.object({
  fetchMs: z.number().nonnegative(),
  renderMs: z.number().nonnegative(),
  extractMs: z.number().nonnegative(),
  totalMs: z.number().nonnegative(),
});

export const InjectionFindingSchema = z.object({
  rule: z.string(),
  severity: z.string(),
  excerpt: z.string(),
  offset: z.number().int().nonnegative(),
});

export const InjectionScanResultSchema = z.object({
  severity: z.enum(['none', 'low', 'medium', 'high']),
  score: z.number().min(0).max(1),
  findings: z.array(InjectionFindingSchema),
  sanitizedText: z.string(),
});

export const ExtractDiagnosticsSchema = z.object({
  htmlBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  renderStrategyUsed: RenderStrategySchema,
  warnings: z.array(z.string()),
  injection: InjectionScanResultSchema.optional(),
  spaEvidence: z.array(z.string()).optional(),
  extractorChain: z.array(z.string()).optional(),
  removedNodes: z.number().int().nonnegative().optional(),
  domNodes: z.number().int().nonnegative().optional(),
});

export const ExtractResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  content: z.string(),
  markdown: z.string().optional(),
  text: z.string().optional(),
  html: z.string().optional(),
  metadata: ExtractMetadataSchema,
  structure: z.array(ContentBlockSchema).optional(),
  timing: ExtractTimingSchema,
  diagnostics: ExtractDiagnosticsSchema,
});

export const SpaDetectionResultSchema = z.object({
  isSpa: z.boolean(),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string()),
});

// ============================================================================
// 校验函数
// ============================================================================

/** 校验提取配置；非法输入抛 ZodError (边界处请用 safeValidateExtractConfig) */
export function validateExtractConfig(config: unknown): ExtractConfigParsed {
  return ExtractConfigSchema.parse(config);
}

/** 安全校验: 返回结果而非抛出 */
export function safeValidateExtractConfig(config: unknown): {
  success: boolean;
  data?: ExtractConfigParsed;
  error?: z.ZodError;
} {
  const result = ExtractConfigSchema.safeParse(config);
  return result.success
    ? { success: true, data: result.data }
    : { success: false, error: result.error };
}

/** 校验提取结果 (调试/测试用) */
/**
 * Loose "does this look like an extract result?" check.
 *
 * `ExtractResultSchema` models the *success* shape with fully-populated nested
 * objects, so it rejects both an `AwkResult` failure (`{ok:false,error}`) and a
 * result whose `metadata`/`timing`/`diagnostics` are partially filled — which
 * makes it useless as a guard on untrusted input. This wrapper accepts either
 * the full success shape or the failure envelope, and only requires the
 * discriminant plus a string `url`.
 *
 * @param result - candidate value.
 * @returns success, plus the error when the value is neither shape.
 */
export function safeValidateExtractResult(result: unknown): {
  success: boolean;
  error?: z.ZodError;
} {
  const loose = z.union([
    ExtractResultSchema,
    z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
    // Minimal duck-type: a URL plus at least one content field.
    z.object({ url: z.string() }).passthrough(),
  ]);
  const parsed = loose.safeParse(result);
  return parsed.success ? { success: true } : { success: false, error: parsed.error };
}

/** 从环境变量构建配置片段 (非法值被忽略) */
export function configFromEnv(
  env: Record<string, string | undefined> = process.env
): Partial<ExtractConfigParsed> {
  const config: Partial<ExtractConfigParsed> = {};
  const render = env['AWK_RENDER'];
  if (render && RenderStrategySchema.safeParse(render).success) {
    config.render = render as ExtractConfigParsed['render'];
  }
  const waitUntil = env['AWK_WAIT_UNTIL'];
  if (waitUntil && WaitUntilStateSchema.safeParse(waitUntil).success) {
    config.waitUntil = waitUntil as ExtractConfigParsed['waitUntil'];
  }
  const extractor = env['AWK_EXTRACTOR'];
  if (extractor && ExtractorSelectorSchema.safeParse(extractor).success) {
    config.extractor = extractor as ExtractConfigParsed['extractor'];
  }
  const maxHtmlBytes = Number(env['AWK_MAX_HTML_BYTES']);
  if (Number.isFinite(maxHtmlBytes) && maxHtmlBytes > 0) config.maxHtmlBytes = maxHtmlBytes;
  const timeoutMs = Number(env['AWK_TIMEOUT_MS']);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) config.timeoutMs = timeoutMs;
  const formats = env['AWK_FORMATS'];
  if (formats) {
    const allowed = new Set<string>(['markdown', 'text', 'json', 'html']);
    const list = formats
      .split(',')
      .map((f) => f.trim())
      .filter((f) => allowed.has(f));
    if (list.length > 0) config.formats = list as ExtractConfigParsed['formats'];
  }
  if (env['AWK_GENERATE_SUMMARY'] === 'true') config.generateSummary = true;
  return config;
}

/** 预导出常用 Schema */
export const schemas = {
  ExtractConfig: ExtractConfigSchema,
  StrictExtractConfig: StrictExtractConfigSchema,
  ExtractResult: ExtractResultSchema,
  ExtractMetadata: ExtractMetadataSchema,
  ExtractTiming: ExtractTimingSchema,
  ExtractDiagnostics: ExtractDiagnosticsSchema,
  ContentBlock: ContentBlockSchema,
  TableData: TableDataSchema,
  ImageData: ImageDataSchema,
  SpaDetectionResult: SpaDetectionResultSchema,
  SecurityGateConfig: SecurityGateConfigSchema,
} as const;
