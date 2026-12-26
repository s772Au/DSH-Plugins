/**
 * @awk/extract — 提取流水线。
 *
 * 契约 §5:
 *   createPipeline(opts?: {
 *     security?: SecurityGate;
 *     fetcher?: IHtmlFetcher;
 *     renderFetcher?: IHtmlFetcher;
 *     cache?: ICache;
 *   }): IExtractionPipeline
 *
 * run(url) 流程:
 *   1. HTTP 抓取 (render='static'/'none' 时不回退渲染)
 *   2. detectSpa()
 *   3. SPA 或有效正文 < 200 字符 → 回退 Playwright
 *   4. 预处理 (去 script/style/nav/footer/aside + 广告 class)
 *   5. 提取器链: readability → fallback
 *   6. 序列化多格式 (markdown / text / json / html)
 *   7. 返回 ExtractResult
 */

import {
  collapseWhitespace,
  err,
  hashContent,
  ok,
  toAwkError,
  type AwkResult,
} from '@awk/core';

import type {
  ContentBlock,
  ExtractConfig,
  ExtractResult,
  ICache,
  IExtractionPipeline,
  IExtractor,
  IHtmlFetcher,
  SecurityGateLike,
  SpaDetectionResult,
} from './types.js';
import {
  DEFAULT_EXTRACT_CONFIG,
  MIN_CONTENT_CHARS,
} from './types.js';
import { resolveConfig, type ResolvedConfig } from './internal/config.js';
import {
  collectLinks,
  countNodes,
  linkDensity,
  paragraphCount,
  parseDocument,
  parseFragment,
} from './internal/dom.js';
import {
  buildMetadata,
  countWords,
  emptyMetadata,
  extractRawMetadata,
  leadSummary,
} from './internal/metadata.js';
import { preprocessHtml } from './internal/preprocess.js';
import { createReadabilityExtractor } from './extractors/readability.js';
import { createFallbackExtractor } from './extractors/fallback.js';
import { createHttpFetcher } from './fetchers/http.js';
import { createPlaywrightFetcher, type PlaywrightFetcher } from './fetchers/playwright.js';
import { analyzeSpa, detectSpa, shouldRender, visibleTextLength } from './spa-detect.js';
import {
  blocksToHtml,
  blocksToMarkdown,
  describe,
  toBlocks,
  toMarkdown,
  toPlainText,
} from './serializers/markdown.js';

const securityGateIds = new WeakMap<object, number>();
let nextSecurityGateId = 1;

function securityGateId(gate: SecurityGateLike | undefined): number {
  if (!gate) return 0;
  let id = securityGateIds.get(gate);
  if (id === undefined) {
    id = nextSecurityGateId++;
    securityGateIds.set(gate, id);
  }
  return id;
}

/** Sort object keys so equivalent `security` / `proxy` bags share a cache entry. */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function extractionCacheKey(
  url: string,
  resolved: ResolvedConfig,
  config: Partial<ExtractConfig>,
  pipelineGateId: number
): string {
  return `${url}::${JSON.stringify({
    r: resolved.render,
    w: resolved.waitUntil,
    s: resolved.waitForSelectors,
    sb: resolved.scrollToBottom,
    e: resolved.extractor,
    f: resolved.formats,
    m: resolved.maxHtmlBytes,
    t: resolved.timeoutMs,
    gs: resolved.generateSummary,
    em: resolved.extractMetadata,
    il: resolved.includeLinks,
    ii: resolved.includeImages,
    // Digest credential-bearing bags: keys may be persisted by an ICache or
    // logged, and must never contain a proxy password / security secret.
    p: config.proxy ? hashContent(JSON.stringify(stableValue(config.proxy))) : null,
    sec: config.security ? hashContent(JSON.stringify(stableValue(config.security))) : null,
    sg: securityGateId(resolved.securityGate),
    psg: pipelineGateId,
  })}`;
}

export interface PipelineOptions {
  security?: SecurityGateLike;
  fetcher?: IHtmlFetcher;
  renderFetcher?: IHtmlFetcher;
  /** Launch overrides for the built-in Playwright render fetcher (e.g. executablePath). */
  launchOptions?: Record<string, unknown>;
  cache?: ICache;
  /** 额外噪音选择器 */
  extraNoiseSelectors?: string[];
  /**
   * Proxy every fetch of this pipeline through this endpoint.
   *
   * Applied to both paths: the static HTTP fetcher dials it per request, and the
   * playwright fetcher binds it at browser launch. Per-request `config.proxy`
   * overrides it for the HTTP path only — a rendered browser cannot change exit
   * mid-session.
   */
  proxy?: { server: string; username?: string; password?: string };
}

/** 一次提取的内部工作集 */
interface WorkContext {
  url: string;
  config: ResolvedConfig;
  rawConfig: Partial<ExtractConfig>;
  html: string;
  fetchMs: number;
  renderMs: number;
  renderStrategyUsed: 'auto' | 'static' | 'spa' | 'none';
  warnings: string[];
  truncated: boolean;
  spa: SpaDetectionResult;
  htmlBytes: number;
  usedRender: boolean;
}


/**
 * Classify a response body when its content type is not an HTML page.
 *
 * `application/json` was listed among the accepted "HTML" types, so a JSON
 * response was handed to readability: `documentElement` was null and the fetch
 * failed with `EMPTY_CONTENT` (or a TypeError from `firstElementChild`). A body
 * that is not HTML must never enter the DOM extractor.
 *
 * @param contentType - the response `content-type` header (may be empty).
 * @param body - the decoded body (used only for sniffing when the header is empty).
 * @returns `'html'`, `'json'`, `'xml'` or `'text'`.
 */
export function classifyBody(contentType: string, body: string): 'html' | 'json' | 'xml' | 'text' {
  const type = (contentType || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type.includes('html') || type.includes('xhtml')) return 'html';
  if (type.includes('json')) return 'json';
  if (type.includes('xml')) return 'xml';
  if (type.startsWith('text/')) return 'text';
  if (type === '') {
    // No header: sniff the first non-space byte. `<` is HTML, `{`/`[` JSON.
    const head = body.trimStart().slice(0, 1);
    if (head === '<') return 'html';
    if (head === '{' || head === '[') return 'json';
  }
  return 'text';
}

/** Build the fence language for the markdown view of a non-HTML body. */
function fenceLanguage(kind: 'json' | 'xml' | 'text'): string {
  return kind === 'text' ? '' : kind;
}


/**
 * Turn a non-HTML body into an `ExtractResult` without touching the DOM.
 *
 * Returns `null` when the body *is* HTML (the caller continues with the normal
 * extractor chain), or a failure when the body exceeds `maxHtmlBytes`.
 *
 * @param args - body, url, content type, resolved config and timings.
 */
function buildNonHtmlResult(args: {
  body: string;
  url: string;
  contentType: string;
  resolved: ResolvedConfig;
  fetchMs: number;
  warnings: string[];
}): AwkResult<ExtractResult | null> {
  const { body, url, contentType, resolved, fetchMs, warnings } = args;
  const kind = classifyBody(contentType, body);
  if (kind === 'html') return ok(null);

  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > resolved.maxHtmlBytes) {
    return err('SIZE_LIMIT_EXCEEDED', `body ${bytes} bytes exceeds maxHtmlBytes ${resolved.maxHtmlBytes}`, {
      details: { url, htmlBytes: bytes, maxHtmlBytes: resolved.maxHtmlBytes, contentType },
    });
  }

  const formats = resolved.formats;
  const wantsJson = formats.includes('json');

  let parsed: unknown;
  let pretty = body;
  if (kind === 'json') {
    try {
      parsed = JSON.parse(body);
      pretty = JSON.stringify(parsed, null, 2);
    } catch {
      /* not strict JSON: keep the raw text, do not fail the fetch */
    }
  }

  const fence = fenceLanguage(kind);
  const markdown = '```' + fence + '\n' + pretty.trim() + '\n```';
  const text = body;

  let content: string;
  if (formats.includes('markdown')) content = markdown;
  else if (formats.includes('text')) content = text;
  else if (formats.includes('html')) content = markdown;
  else content = pretty;

  const metadata = {
    title: '',
    wordCount: text.trim() === '' ? 0 : text.trim().split(/\s+/).length,
    extractionScore: 1,
    extractorUsed: 'raw',
    ...(parsed !== undefined ? { json: parsed } : {}),
  } as ExtractResult['metadata'];

  const result: ExtractResult = {
    url,
    title: '',
    content,
    markdown,
    text,
    metadata,
    structure: [],
    ...(wantsJson ? { json: parsed !== undefined ? parsed : { contentType, text } } : {}),
    timing: { totalMs: fetchMs, fetchMs, extractMs: 0, renderMs: 0 },
    diagnostics: {
      htmlBytes: bytes,
      truncated: false,
      renderStrategyUsed: 'static',
      warnings: [...warnings, `non-HTML response (${contentType || 'unknown content-type'}): returned as ${kind} without DOM extraction`],
      spaEvidence: [],
      extractorChain: [`raw(${kind})`],
      removedNodes: 0,
      domNodes: 0,
    },
  };
  return ok(result);
}

/**
 * 创建提取流水线。
 */
export function createPipeline(opts: PipelineOptions = {}): IExtractionPipeline {
  const security = opts.security;
  const fetcher: IHtmlFetcher =
    opts.fetcher ?? createHttpFetcher({ security, ...(opts.proxy ? { proxy: opts.proxy } : {}) });
  const renderFetcher: IHtmlFetcher =
    opts.renderFetcher ?? createPlaywrightFetcher({
      security,
      ...(opts.proxy ? { proxy: opts.proxy } : {}),
      ...(opts.launchOptions ? { launchOptions: opts.launchOptions } : {}),
    });
  const cache = opts.cache;
  const extraNoiseSelectors = opts.extraNoiseSelectors ?? [];
  const pipelineGateId = securityGateId(security);

  // 契约 §5 `extractor` 选项:
  //   'readability' → 强制 linkedom DOM 的 Readability
  //   'linkedom'    → 同上 (linkedom 是 Node 端 DOM 实现, 与 readability 配合使用)
  //   'auto'        → 运行时自选 (Node 端即 linkedom)
  const readabilityLinkedom = createReadabilityExtractor({ useLinkedom: true });
  const fallback = createFallbackExtractor({ extraSelectors: extraNoiseSelectors });

  // --- 缓存 ---
  const cacheGet = (key: string): ExtractResult | null => {
    if (!cache) return null;
    try {
      const raw = cache.get(key);
      if (raw && typeof raw === 'object' && 'ok' in raw) {
        return raw.ok ? (raw.value as ExtractResult | null) : null;
      }
      return (raw as ExtractResult | null) ?? null;
    } catch {
      return null;
    }
  };
  const cacheSet = (key: string, value: ExtractResult): void => {
    if (!cache) return;
    try {
      cache.set(key, value);
    } catch {
      /* 缓存失败不影响主流程 */
    }
  };

  // -------------------------------------------------------------------------
  // 主流程
  // -------------------------------------------------------------------------

  async function extractFromHtml(
    html: string,
    url: string,
    config: Partial<ExtractConfig>,
    fetchMs: number,
    renderMs: number,
    renderStrategyUsed: WorkContext['renderStrategyUsed'],
    presetWarnings: string[] = [],
    precomputedSpa?: SpaDetectionResult
  ): Promise<AwkResult<ExtractResult>> {
    const startedAt = Date.now();
    const resolved = resolveConfig(config);
    const htmlBytes = Buffer.byteLength(html, 'utf8');

    if (htmlBytes > resolved.maxHtmlBytes) {
      return err(
        'SIZE_LIMIT_EXCEEDED',
        `html ${htmlBytes} bytes exceeds maxHtmlBytes ${resolved.maxHtmlBytes}`,
        { details: { url, htmlBytes, maxHtmlBytes: resolved.maxHtmlBytes } }
      );
    }

    // `precomputedSpa` is only supplied by `run` for the exact HTML string it
    // analysed. When rendering replaced the HTML it is undefined and the new
    // document is detected here.
    const spa = precomputedSpa ?? detectSpa(html);

    // --- 预处理 ---
    const pre = preprocessHtml(html, extraNoiseSelectors);

    // --- 提取器链 ---
    const chain: string[] = [];
    const warnings: string[] = [...presetWarnings];
    if (pre.removed > 0) warnings.push(`preprocess removed ${pre.removed} noise nodes`);

    // 兜底链: readability → fallback (契约 §5 行为要求 2)
    const extractors: IExtractor[] = [readabilityLinkedom, fallback];

    let chosen: ExtractResult | null = null;
    let lastError: AwkResult<ExtractResult> | null = null;

    for (const extractor of extractors) {
      if (!extractor.canHandle(pre.html)) {
        warnings.push(`${extractor.name}: canHandle=false`);
        chain.push(`${extractor.name}(skipped)`);
        continue;
      }
      chain.push(extractor.name);
      const attempt = await extractor.extract(pre.html, url, config);
      if (!attempt.ok) {
        lastError = attempt;
        warnings.push(`${extractor.name}: ${attempt.error.code} ${attempt.error.message}`);
        continue;
      }
      const candidate = attempt.value;
      const textLength = (candidate.text ?? '').length;
      if (textLength < MIN_CONTENT_CHARS && extractor !== fallback) {
        // 正文过短 → 继续尝试下一提取器 (契约要求 2)
        warnings.push(
          `${extractor.name}: body too short (${textLength} < ${MIN_CONTENT_CHARS}), trying next`
        );
        if (!chosen || textLength > (chosen.text ?? '').length) chosen = candidate;
        continue;
      }
      chosen = candidate;
      break;
    }

    if (!chosen) {
      if (lastError && !lastError.ok) return lastError;
      return err('EXTRACTION_FAILED', 'all extractors failed', {
        details: { url, chain },
      });
    }

    // --- 诊断补全 ---
    const { document: domDoc, body } = parseFragment(pre.html);
    chosen.diagnostics = {
      ...chosen.diagnostics,
      htmlBytes,
      truncated: false,
      renderStrategyUsed,
      warnings: [...new Set([...warnings, ...chosen.diagnostics.warnings])],
      spaEvidence: spa.evidence,
      extractorChain: chain,
      removedNodes: pre.removed,
      domNodes: countNodes(domDoc.documentElement ?? domDoc),
    };

    // --- 元数据重算 (链接密度/段落数以清洗后的正文为准) ---
    if (resolved.extractMetadata) {
      const text = chosen.text ?? chosen.content;
      const density = body ? linkDensity(body) : 0;
      const paras = body ? paragraphCount(body) : 0;
      // NOTE: use the original html — preprocessing drops <head>, which holds
      // <title>/<meta>/<link rel=canonical>.
      const rawMeta = extractRawMetadata(parseDocument(html, false).document, url);
      const rebuilt = buildMetadata({
        raw: {
          ...rawMeta,
          ...(chosen.metadata.title ? { title: chosen.metadata.title } : {}),
          ...(chosen.metadata.byline ? { byline: chosen.metadata.byline } : {}),
          ...(chosen.metadata.siteName ? { siteName: chosen.metadata.siteName } : {}),
          ...(chosen.metadata.language ? { language: chosen.metadata.language } : {}),
          ...(chosen.metadata.publishedAt ? { publishedAt: chosen.metadata.publishedAt } : {}),
          ...(chosen.metadata.author ? { author: chosen.metadata.author } : {}),
          ...(chosen.metadata.excerpt ? { excerpt: chosen.metadata.excerpt } : {}),
          ...(chosen.metadata.keywords ? { keywords: chosen.metadata.keywords } : {}),
          ...(chosen.metadata.canonicalUrl ? { canonicalUrl: chosen.metadata.canonicalUrl } : {}),
        },
        textLength: text.length,
        linkDensity: density,
        paragraphCount: paras,
        extractorUsed: chosen.metadata.extractorUsed,
        wordCount: countWords(text),
        fallbackTitle: chosen.title,
      });
      chosen.metadata = rebuilt;
    } else {
      chosen.metadata = emptyMetadata(chosen.metadata.extractorUsed);
    }

    if (!chosen.metadata.title) chosen.metadata.title = chosen.title;
    if (!chosen.title) chosen.title = chosen.metadata.title ?? '';

    // --- 摘要 ---
    if (resolved.generateSummary) {
      const summary = leadSummary(chosen.text ?? '');
      if (summary) chosen.metadata.excerpt = summary;
    }

    // --- 多格式序列化 ---
    const structure: ContentBlock[] =
      chosen.structure && chosen.structure.length > 0
        ? chosen.structure
        : (() => {
            const blocks = toBlocks(chosen.html ?? pre.html);
            return blocks.ok ? blocks.value : [];
          })();

    // 契约 §5 `includeImages: false` → 剔除图片块
    const filteredStructure = resolved.includeImages
      ? structure
      : structure.filter((block) => block.type !== 'image');
    chosen.structure = filteredStructure;

    // Prefer the extractor's own markdown when block reconstruction would lose
    // content: `toBlocks` can only recover what it parsed, while the extractor
    // already produced the full body. Reconstruction is only better when it
    // actually yields at least as much text.
    const fromBlocks = filteredStructure.length > 0 ? blocksToMarkdown(filteredStructure).trim() : '';
    const extractorMarkdown = (chosen.markdown ?? '').trim();
    const markdown =
      (fromBlocks.length >= extractorMarkdown.length ? fromBlocks : '') ||
      extractorMarkdown ||
      chosen.content;
    chosen.markdown = markdown;
    chosen.content = markdown;

    if (resolved.formats.includes('text') || chosen.text === undefined) {
      // Re-derive plain text from the *article* html, never from the whole page:
      // pre.html still contains site chrome and would dilute the body.
      const textSource = chosen.html ?? markdown;
      const textResult = toPlainText(textSource);
      const derived = (textResult.ok ? textResult.value : '').trim();
      const existing = (chosen.text ?? '').trim();
      // Keep whichever representation carries more real content.
      chosen.text = derived.length >= existing.length ? derived : existing;
    }
    if (resolved.formats.includes('html')) {
      chosen.html =
        filteredStructure.length > 0 ? blocksToHtml(filteredStructure) : chosen.html ?? pre.html;
    }
    // 默认总是保留 html 字段 (契约中为可选，但诊断需要)
    if (chosen.html === undefined) chosen.html = pre.html;

    // 契约 §5 `includeLinks: true` → 追加从正文中抽取的链接清单
    if (resolved.includeLinks) {
      // 从**预处理后**的整页取链接 (已剔除 nav/footer/广告)，
      // 而不是只从 structure 重建的 html (后者已丢失行内链接的原始 href)
      const links = body ? collectLinks(body) : [];
      const unique = [...new Map(links.map((l) => [l.href, l])).values()].slice(0, 200);
      if (unique.length > 0) {
        const list = unique
          .map((l) => `- [${l.text || l.href}](${l.href})`)
          .join('\n');
        chosen.content = `${chosen.content}\n\n## Links\n\n${list}`.trim();
        chosen.markdown = chosen.content;
      }
    }

    // --- formats: the requested output decides the primary `content` ---
    //
    // `formats` used to be only half honoured: `text`/`html` were computed but
    // `content` always stayed markdown, and `json` was never produced at all, so
    // `formats: ["json"]` returned markdown. The primary view now follows the
    // caller's request; every representation stays available as its own field.
    const wantsJson = resolved.formats.includes('json');
    const structuredJson = {
      title: chosen.title,
      url: chosen.url,
      metadata: chosen.metadata,
      structure: filteredStructure.slice(0, 200),
    };
    if (wantsJson) chosen.json = structuredJson;
    if (!resolved.formats.includes('markdown')) {
      if (resolved.formats.includes('text')) chosen.content = chosen.text ?? chosen.content;
      else if (resolved.formats.includes('html')) chosen.content = chosen.html ?? chosen.content;
      else if (resolved.formats.includes('json')) chosen.content = JSON.stringify(structuredJson);
    }

    // --- 安全网关: 注入检测 ---
    const gate = resolved.securityGate ?? security;
    if (gate?.processText) {
      try {
        const processed = gate.processText(chosen.content, { url });
        if (processed.injection) {
          chosen.diagnostics.injection = processed.injection;
          const severity = processed.injection.severity;
          if (severity === 'high') {
            chosen.diagnostics.warnings.push('prompt injection detected (high severity)');
          }
        }
        // The gate's `text` is the *wrapped* form (delimiters + notice) meant
        // for downstream LLM prompts, not the article body. Keep `content`
        // clean and expose the wrapper separately so callers can opt in.
        if (typeof processed.text === 'string' && processed.text.length > 0) {
          chosen.diagnostics.untrustedText = processed.text;
        }
      } catch (e) {
        chosen.diagnostics.warnings.push(`security.processText failed: ${describe(e)}`);
      }
    }

    // --- 计时 ---
    const extractMs = Date.now() - startedAt;
    chosen.timing = {
      fetchMs,
      renderMs,
      extractMs,
      totalMs: fetchMs + renderMs + extractMs,
    };
    chosen.url = url;

    return ok(chosen);
  }

  // -------------------------------------------------------------------------
  // run(url)
  // -------------------------------------------------------------------------

  async function run(
    url: string,
    config: Partial<ExtractConfig> = {}
  ): Promise<AwkResult<ExtractResult>> {
    try {
      if (typeof url !== 'string' || url.trim().length === 0) {
        return err('INVALID_ARGUMENT', 'pipeline.run: url must be a non-empty string');
      }
      const resolved = resolveConfig(config);

      // --- 缓存 ---
      const cacheKey = extractionCacheKey(url, resolved, config, pipelineGateId);
      const cached = cacheGet(cacheKey);
      if (cached) return ok(cached);

      // --- 1. 抓取 ---
      //
      // `render: 'spa'` means the caller already knows the page needs a browser.
      // Fetching over HTTP first is not just wasted work: a network path that
      // only the browser can reach (proxy, TLS fingerprint, JS challenge) fails
      // here and the renderer never runs. Skip straight to the browser instead.
      const browserFirst = resolved.render === 'spa';
      let html: string;
      let fetchTotalMs = 0;
      let renderMs = 0;
      let usedRender = false;
      let strategy: WorkContext['renderStrategyUsed'] =
        resolved.render === 'none' ? 'none' : 'static';
      const warnings: string[] = [];

      if (browserFirst) {
        const renderStarted = Date.now();
        const rendered = await renderFetcher.fetch(url, config);
        renderMs = Date.now() - renderStarted;
        if (!rendered.ok) return rendered;
        html = rendered.value.html;
        usedRender = true;
        strategy = 'spa';
      } else {
        const fetchStarted = Date.now();
        const fetched = await fetcher.fetch(url, config);
        fetchTotalMs = Date.now() - fetchStarted;
        if (!fetched.ok) return fetched;
        html = fetched.value.html;

        // A non-HTML body (JSON/plain text/XML) never enters the DOM extractor:
        // readability on `application/json` fails with EMPTY_CONTENT, or throws
        // on a null `documentElement`. Return it as text/structured JSON instead.
        const nonHtml = buildNonHtmlResult({
          body: html,
          url,
          contentType: fetched.value.headers?.['content-type'] ?? '',
          resolved,
          fetchMs: fetchTotalMs,
          warnings,
        });
        if (!nonHtml.ok) return nonHtml;
        if (nonHtml.value !== null) {
          // Non-HTML pass-through is just as cacheable as HTML extraction;
          // returning here used to skip the cache write entirely.
          cacheSet(cacheKey, nonHtml.value);
          return ok(nonHtml.value);
        }
      }

      // --- 2/3. SPA 检测与渲染回退 ---
      const renderAllowed = resolved.render === 'auto';
      const staticOnly = resolved.render === 'static' || resolved.render === 'none';
      // Detection for the HTML currently held. It is handed to shouldRender and
      // (only while `html` stays the same string) to extractFromHtml, so a
      // static page pays for one analysis instead of two detectSpa calls plus
      // an extra visibleTextLength. If rendering replaces the HTML the cached
      // detection is cleared and the rendered document is analysed again.
      let spaDetection: SpaDetectionResult | undefined;

      if (!staticOnly && !browserFirst) {
        const analysis = analyzeSpa(html);
        const detection = analysis.detection;
        spaDetection = detection;
        const decision = shouldRender(html, detection, MIN_CONTENT_CHARS, analysis.textLength);
        const forcedSpa = resolved.render === 'spa';
        const needsRender = forcedSpa || (renderAllowed && decision.should);

        if (needsRender) {
          const renderStarted = Date.now();
          const rendered = await renderFetcher.fetch(url, config);
          renderMs = Date.now() - renderStarted;

          if (rendered.ok) {
            const renderedText = visibleTextLength(rendered.value.html);
            const originalText = analysis.textLength;
            if (renderedText >= originalText || forcedSpa) {
              const nextHtml = rendered.value.html;
              // Reuse is valid only for byte-identical HTML; a rendered document
              // must be re-analysed so diagnostics.spaEvidence reflects it.
              if (nextHtml !== html) spaDetection = undefined;
              html = nextHtml;
              usedRender = true;
              strategy = 'spa';
            } else {
              warnings.push(
                `render produced less text (${renderedText} < ${originalText}); keeping static html`
              );
            }
          } else if (rendered.error.code === 'NOT_IMPLEMENTED') {
            warnings.push('playwright unavailable; continuing with static html');
          } else {
            warnings.push(
              `render failed: ${rendered.error.code} ${rendered.error.message}`
            );
          }
          // A rendered page has no separate HTTP timing: it is all render.
        } else if (resolved.render === 'auto') {
          strategy = 'static';
        }
      }

      // --- 4-7. 提取 + 序列化 ---
      const result = await extractFromHtml(
        html,
        url,
        config,
        fetchTotalMs,
        renderMs,
        strategy,
        warnings,
        spaDetection
      );
      if (!result.ok) return result;

      const value = result.value;
      value.diagnostics.renderStrategyUsed = usedRender ? 'spa' : strategy;
      value.diagnostics.truncated = false;
      cacheSet(cacheKey, value);
      return ok(value);
    } catch (e) {
      const awkErr = toAwkError(e, 'INTERNAL_ERROR');
      return { ok: false, error: awkErr };
    }
  }

  // -------------------------------------------------------------------------
  // runFromHtml(html, url)
  // -------------------------------------------------------------------------

  async function runFromHtml(
    html: string,
    url: string,
    config: Partial<ExtractConfig> = {}
  ): Promise<AwkResult<ExtractResult>> {
    try {
      if (typeof html !== 'string') {
        return err('INVALID_ARGUMENT', 'pipeline.runFromHtml: html must be a string');
      }
      if (typeof url !== 'string' || url.trim().length === 0) {
        return err('INVALID_ARGUMENT', 'pipeline.runFromHtml: url must be a non-empty string');
      }
      if (html.trim().length === 0) {
        return err('EMPTY_CONTENT', 'pipeline.runFromHtml: html is empty', {
          details: { url },
        });
      }
      const resolved = resolveConfig(config);
      const bytes = Buffer.byteLength(html, 'utf8');
      if (bytes > resolved.maxHtmlBytes) {
        return err(
          'SIZE_LIMIT_EXCEEDED',
          `html ${bytes} bytes exceeds maxHtmlBytes ${resolved.maxHtmlBytes}`,
          { details: { url, htmlBytes: bytes, maxHtmlBytes: resolved.maxHtmlBytes } }
        );
      }
      return await extractFromHtml(
        html,
        url,
        config,
        0,
        0,
        resolved.render === 'none' ? 'none' : 'static',
        []
      );
    } catch (e) {
      const awkErr = toAwkError(e, 'INTERNAL_ERROR');
      return { ok: false, error: awkErr };
    }
  }

  return {
    run,
    runFromHtml,
    async close(): Promise<void> {
      const closable = renderFetcher as Partial<PlaywrightFetcher>;
      if (typeof closable.close === 'function') {
        try {
          await closable.close();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/** 便捷函数: 从 HTML 直接提取 (单次使用) */
export async function extractFromHtml(
  html: string,
  url: string,
  config: Partial<ExtractConfig> = {}
): Promise<AwkResult<ExtractResult>> {
  const pipeline = createPipeline();
  try {
    return await pipeline.runFromHtml(html, url, config);
  } finally {
    await pipeline.close();
  }
}

/** 便捷函数: 抓取并提取 (单次使用) */
export async function extractUrl(
  url: string,
  config: Partial<ExtractConfig> = {}
): Promise<AwkResult<ExtractResult>> {
  const pipeline = createPipeline();
  try {
    return await pipeline.run(url, config);
  } finally {
    await pipeline.close();
  }
}

/** 供测试: 用自定义 fetcher 构造 */
export function createTestPipeline(fetcher: IHtmlFetcher): IExtractionPipeline {
  return createPipeline({ fetcher, renderFetcher: fetcher });
}

export { collapseWhitespace };
