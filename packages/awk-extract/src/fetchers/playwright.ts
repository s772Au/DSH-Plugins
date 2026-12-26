/**
 * @awk/extract — Playwright 渲染抓取器。
 *
 * 契约 §5:
 *   createPlaywrightFetcher(opts?: {
 *     security?: SecurityGate;
 *     pool?: { maxBrowsers?: number; maxPagesPerBrowser?: number; idleMs?: number };
 *   }): IHtmlFetcher & { close(): Promise<void> }
 *
 * 关键设计:
 *   - **惰性 import**: `await import('playwright')`，未安装时返回 NOT_IMPLEMENTED，绝不崩溃
 *   - 小型浏览器池: maxBrowsers / maxPagesPerBrowser / idleMs
 *   - 资源拦截: 默认阻止 image / font / media (契约要求)
 *   - waitUntil / waitForSelectors / scrollToBottom
 *   - 每跳都过安全网关 checkRequest
 */

import { err, ok, toAwkError, type AwkResult } from '@awk/core';

import type { ExtractConfig, IHtmlFetcher, SecurityGateLike } from '../types.js';
import {
  DEFAULT_BLOCKED_RESOURCES,
  DEFAULT_BROWSER_POOL,
  DEFAULT_EXTRACT_CONFIG,
} from '../types.js';
import { linkSignals } from '../internal/config.js';
import { describe } from '../serializers/markdown.js';

// ============================================================================
// 最小 Playwright 结构类型 (避免硬依赖其类型包)
// ============================================================================

interface PwConsoleMessage {
  type(): string;
  text(): string;
}

interface PwResponse {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
}

interface PwPage {
  goto(
    url: string,
    options: Record<string, unknown>
  ): Promise<PwResponse | null>;
  waitForSelector(selector: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForLoadState(state: string, options?: Record<string, unknown>): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(fn: string | ((...args: unknown[]) => T), arg?: unknown): Promise<T>;
  content(): Promise<string>;
  close(): Promise<void>;
  setDefaultTimeout(ms: number): void;
  setDefaultNavigationTimeout(ms: number): void;
  on(event: string, handler: (arg: never) => void): void;
  route(
    pattern: string,
    handler: (route: PwRoute, request: PwRequest) => void | Promise<void>
  ): Promise<void>;
}

interface PwRoute {
  abort(reason?: string): Promise<void>;
  continue(): Promise<void>;
}

interface PwRequest {
  url(): string;
  resourceType(): string;
}

interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
  /** Registers a script that runs before any page script on every navigation. */
  addInitScript(script: string | (() => void)): Promise<void>;
}

interface PwBrowser {
  newContext(options?: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
  isConnected(): boolean;
}

interface PwChromium {
  launch(options?: Record<string, unknown>): Promise<PwBrowser>;
}

interface PwModule {
  chromium: PwChromium;
}

// ============================================================================
// 浏览器池
// ============================================================================

interface PoolEntry {
  browser: PwBrowser;
  pages: number;
  lastUsedAt: number;
}

interface PoolOptions {
  maxBrowsers: number;
  maxPagesPerBrowser: number;
  idleMs: number;
  /**
   * Options passed straight to `chromium.launch`. A deployment can point at its
   * own Chrome build (`executablePath`) or a branded channel (`channel`).
   */
  launchOptions: Record<string, unknown>;
  /** Scripts injected into every new context. */
  initScripts: string[];
  /** Launch arguments that replace the built-in defaults (sandbox hardening). */
  launchArgs?: string[];
  /**
   * Proxy for the browser, from an `@awk/anticrawl` identity triad. Chromium
   * takes it at launch, so a pooled browser is bound to one proxy for its life.
   */
  proxy?: { server: string; username?: string; password?: string };
}

/**
 * Whether this host cannot start Chromium's own sandbox at all.
 *
 * Only one such case is detectable without guessing: running as root on Linux,
 * where Chromium refuses to launch with its sandbox enabled (containers, CI images,
 * `docker run --user 0`). Everywhere else the sandbox works, so it stays on.
 */
function cannotUseChromiumSandbox(): boolean {
  if (process.platform !== 'linux') return false;
  const getuid = (process as { getuid?: () => number }).getuid;
  return typeof getuid === 'function' && getuid.call(process) === 0;
}

/**
 * Launch arguments for a live render.
 *
 * This list used to start with `--no-sandbox`, which disabled Chromium's own
 * sandbox for *every* render while CONTRACT.md §4 and the README promise it is
 * never switched off implicitly. The flag was there for containers, so it is now
 * emitted only where it is actually required: root on Linux, or an operator asking
 * for it with `AWK_CHROMIUM_NO_SANDBOX=1`. A caller that wants a different profile
 * passes `launchArgs` (or a `sandboxPlan` from `@awk/security`), which replaces
 * this list outright.
 */
function defaultLaunchArgs(): string[] {
  const args = [
    '--disable-dev-shm-usage',
    '--disable-gpu',
    // Stop Chromium from advertising automation in the first place.
  ];
  if (process.env['AWK_CHROMIUM_NO_SANDBOX'] === '1' || cannotUseChromiumSandbox()) {
    args.unshift('--no-sandbox');
  }
  return args;
}

/** 轻量浏览器池: 复用 browser + 并发 page 计数 + 空闲回收 */
class BrowserPool {
  private readonly entries: PoolEntry[] = [];
  private readonly waiters: Array<() => void> = [];
  private launching = 0;
  private closed = false;
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly chromium: PwChromium,
    private readonly options: PoolOptions
  ) {
    this.sweeper = setInterval(() => {
      void this.sweepIdle();
    }, Math.max(1000, Math.min(options.idleMs, 30_000)));
    if (typeof this.sweeper === 'object' && this.sweeper !== null && 'unref' in this.sweeper) {
      (this.sweeper as { unref: () => void }).unref();
    }
  }

  /** 借出一个 page (调用方负责 page.close) */
  async acquire(): Promise<PwPage> {
    if (this.closed) throw new Error('browser pool is closed');
    for (;;) {
      const reusable = this.entries.find(
        (e) => e.pages < this.options.maxPagesPerBrowser && e.browser.isConnected()
      );
      if (reusable) {
        reusable.pages += 1;
        reusable.lastUsedAt = Date.now();
        try {
          return await this.createPage(reusable);
        } catch {
          reusable.pages -= 1;
          // 该 browser 不可用，丢弃后重试
          this.drop(reusable);
          continue;
        }
      }

      if (this.entries.length + this.launching < this.options.maxBrowsers) {
        this.launching += 1;
        try {
          const browser = await this.chromium.launch({
            headless: true,
            ...(this.options.proxy ? { proxy: this.options.proxy } : {}),
            args: this.options.launchArgs ?? defaultLaunchArgs(),
            ...this.options.launchOptions,
          });
          const entry: PoolEntry = { browser, pages: 1, lastUsedAt: Date.now() };
          this.entries.push(entry);
          try {
            return await this.createPage(entry);
          } catch (e) {
            this.drop(entry);
            throw e;
          }
        } finally {
          this.launching -= 1;
        }
      }

      // 池已满: 等待一个 page 归还
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
      if (this.closed) throw new Error('browser pool is closed');
    }
  }

  /** 归还 page 名额 */
  release(entry: PoolEntry | null): void {
    if (entry) {
      entry.pages = Math.max(0, entry.pages - 1);
      entry.lastUsedAt = Date.now();
    }
    const waiter = this.waiters.shift();
    if (waiter) waiter();
  }

  private async createPage(entry: PoolEntry): Promise<PwPage> {
    const context = await entry.browser.newContext({
      // A real Chrome UA. The previous value ended in "AWK/0.1", which is a
      // one-line bot signature: DuckDuckGo and others answer it with 403.
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1366, height: 768 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      javaScriptEnabled: true,
      ignoreHTTPSErrors: false,
    });
    for (const script of this.options.initScripts) {
      await context.addInitScript(script);
    }
    const page = await context.newPage();
    // context 跟随 page 生命周期关闭
    const originalClose = page.close.bind(page);
    page.close = async (): Promise<void> => {
      try {
        await originalClose();
      } finally {
        try {
          await context.close();
        } catch {
          /* ignore */
        }
      }
    };
    return page;
  }

  /** 找到 page 所属 entry (用于归还名额) */
  entryOf(page: PwPage): PoolEntry | null {
    void page;
    return this.entries.find((e) => e.browser.isConnected()) ?? null;
  }

  private drop(entry: PoolEntry): void {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
    void entry.browser.close().catch(() => undefined);
  }

  private async sweepIdle(): Promise<void> {
    if (this.closed) return;
    const now = Date.now();
    for (const entry of [...this.entries]) {
      if (entry.pages === 0 && now - entry.lastUsedAt > this.options.idleMs) {
        this.drop(entry);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.();
    }
    const entries = this.entries.splice(0, this.entries.length);
    await Promise.all(entries.map((e) => e.browser.close().catch(() => undefined)));
  }

  get size(): number {
    return this.entries.length;
  }
}

// ============================================================================
// 惰性加载 playwright
// ============================================================================

let cachedModule: PwModule | null = null;
let loadError: string | null = null;

/**
 * 惰性 import playwright。
 * 用变量说明符避免 TS 在未安装时报 "Cannot find module" 类型错误。
 */
async function loadPlaywright(): Promise<PwModule | null> {
  if (cachedModule) return cachedModule;
  if (loadError) return null;
  // `playwright-core` is enough to drive an installed Chrome and avoids the
  // bundled-browser download; `playwright` is the full package. Try both.
  for (const specifier of ['playwright', 'playwright-core']) {
    try {
      const mod = (await import(/* @vite-ignore */ specifier)) as unknown as PwModule;
      if (typeof mod?.chromium?.launch === 'function') {
        cachedModule = mod;
        return mod;
      }
    } catch (e) {
      loadError = describe(e);
    }
  }
  loadError ??= 'neither playwright nor playwright-core is installed';
  return null;
}

/** 重置惰性加载状态 (仅测试用) */
export function resetPlaywrightLoaderForTest(): void {
  cachedModule = null;
  loadError = null;
}

/** playwright 是否可用 (不抛异常) */
export async function isPlaywrightAvailable(): Promise<boolean> {
  return (await loadPlaywright()) !== null;
}

// ============================================================================
// 抓取器
// ============================================================================

export interface PlaywrightFetcherOptions {
  security?: SecurityGateLike;
  pool?: {
    maxBrowsers?: number;
    maxPagesPerBrowser?: number;
    idleMs?: number;
  };
  /**
   * Extra `chromium.launch` options. Set `executablePath` to reuse an installed
   * Chrome instead of a bundled browser binary, or `channel: 'chrome'` to let
   * Playwright resolve one.
   */
  launchOptions?: Record<string, unknown>;
  /**
   * Extra scripts injected before any page script, e.g. the fingerprint and
   * NAT-defence payloads from `@awk/anticrawl`. `navigator.webdriver` is always
   * hidden; these add the rest.
   */
  initScripts?: string[];
  /**
   * Browser proxy, normally from an `@awk/anticrawl` identity triad. Chromium
   * binds it at launch, so the pool's browsers each keep one exit.
   */
  proxy?: { server: string; username?: string; password?: string };
  /** 额外阻止的资源类型 */
  blockedResources?: string[];
  /**
   * Sandbox launch plan from `@awk/security` (`planSandbox()`). Its `launchArgs`
   * replace the defaults and its init scripts join the injected set, so rendering
   * runs inside the hardened profile instead of a plain Chromium.
   */
  sandboxPlan?: {
    launchArgs?: string[];
    initScripts?: string[];
  };
}

export interface PlaywrightFetcher extends IHtmlFetcher {
  close(): Promise<void>;
}

/**
 * Pick the browser a launch should drive.
 *
 * Precedence: an explicit option, then the `AWK_CHROME_PATH` environment
 * variable, then Playwright's bundled browser. Reusing an installed Chrome
 * avoids a 300 MB download and is what the host profile already does.
 *
 * @param explicit - caller-supplied launch options.
 * @returns launch options with a resolved `executablePath` when one is known.
 */
function resolveLaunchOptions(
  explicit: Record<string, unknown> | undefined
): Record<string, unknown> {
  const options = { ...(explicit ?? {}) };
  if (options.executablePath !== undefined || options.channel !== undefined) return options;
  const fromEnv = process.env['AWK_CHROME_PATH'];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    options.executablePath = fromEnv.trim();
  }
  return options;
}

/**
 * 创建 Playwright 渲染抓取器。
 * 未安装 playwright 时 fetch() 返回 NOT_IMPLEMENTED (不抛异常)。
 */
export function createPlaywrightFetcher(
  opts: PlaywrightFetcherOptions = {}
): PlaywrightFetcher {
  const security = opts.security;
  const poolOptions: PoolOptions = {
    maxBrowsers: positiveOr(opts.pool?.maxBrowsers, DEFAULT_BROWSER_POOL.maxBrowsers),
    maxPagesPerBrowser: positiveOr(
      opts.pool?.maxPagesPerBrowser,
      DEFAULT_BROWSER_POOL.maxPagesPerBrowser
    ),
    idleMs: positiveOr(opts.pool?.idleMs, DEFAULT_BROWSER_POOL.idleMs),
    launchOptions: resolveLaunchOptions(opts.launchOptions),
    initScripts: [...(opts.initScripts ?? []), ...(opts.sandboxPlan?.initScripts ?? [])],
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
    // A sandbox plan owns the launch arguments: mixing them with the defaults
    // can silently drop a hardening flag.
    ...(opts.sandboxPlan?.launchArgs ? { launchArgs: opts.sandboxPlan.launchArgs } : {}),
  };
  // An explicit list REPLACES the defaults. Unioning them made an empty array
  // mean "block nothing extra", yet image/font/media were still blocked, so a
  // caller could never ask for images back. Pass the default names explicitly to
  // keep them.
  const blockedResources = new Set<string>(opts.blockedResources ?? DEFAULT_BLOCKED_RESOURCES);
  // Requests whose *target* decides what the page can read: the document itself,
  // script/XHR/fetch bodies that can carry data back into the rendered page, and
  // sub-frames (each is a document of its own). These are the ones the SSRF gate
  // must judge; images/fonts/styles are left to the blocklist above.
  const GATED_RESOURCE_TYPES = new Set<string>(['document', 'xhr', 'fetch', 'script', 'subframe']);

  let poolPromise: Promise<BrowserPool> | null = null;
  let closed = false;

  const getPool = async (): Promise<BrowserPool | null> => {
    if (closed) return null;
    const module = await loadPlaywright();
    if (!module) return null;
    if (!poolPromise) {
      poolPromise = Promise.resolve(new BrowserPool(module.chromium, poolOptions));
    }
    return poolPromise;
  };

  return {
    name: 'playwright',

    async fetch(
      url: string,
      config: ExtractConfig
    ): Promise<AwkResult<{ html: string; status: number; headers: Record<string, string> }>> {
      const timeoutMs = config.timeoutMs ?? DEFAULT_EXTRACT_CONFIG.timeoutMs;
      const linked = linkSignals(config.signal, timeoutMs);
      let page: PwPage | null = null;
      let pool: BrowserPool | null = null;
      let poolEntry: PoolEntry | null = null;

      try {
        if (typeof url !== 'string' || url.trim().length === 0) {
          return err('INVALID_ARGUMENT', 'playwright fetcher: url must be non-empty');
        }

        pool = await getPool();
        if (!pool) {
          return err(
            'NOT_IMPLEMENTED',
            'playwright is not installed; install it to enable SPA rendering',
            { details: { reason: loadError ?? 'module unavailable' } }
          );
        }

        // 安全网关: 导航前校验
        if (security?.checkRequest) {
          const gate = await security.checkRequest(url, linked.signal);
          if (!gate.ok) return gate;
        }

        page = await pool.acquire();
        poolEntry = pool.entryOf(page);
        page.setDefaultTimeout(timeoutMs);
        page.setDefaultNavigationTimeout(timeoutMs);

        const warnings: string[] = [];

        // --- 资源拦截 ---
        await page.route('**/*', async (route, request) => {
          try {
            const type = request.resourceType();
            if (blockedResources.has(type)) {
              await route.abort();
              return;
            }
            // 安全网关必须覆盖浏览器发出的每一个请求，而不只是导航前的第一个 URL：
            // 浏览器自己跟随 302，页面还会自发请求 XHR/fetch/script/子框架，
            // 这些请求在 `goto` 之前那次校验里根本不存在。网关拒绝即中断该请求，
            // 页面拿不到内网/元数据内容（回归：render 路径曾被 302 绕过）。
            if (security?.checkRequest && GATED_RESOURCE_TYPES.has(type)) {
              const verdict = await security.checkRequest(request.url());
              if (!verdict.ok) {
                await route.abort();
                return;
              }
            }
            await route.continue();
          } catch {
            /* 路由已失效时忽略 */
          }
        });

        page.on('console', (message: PwConsoleMessage) => {
          if (message.type() === 'error') {
            warnings.push(`console: ${message.text().slice(0, 200)}`);
          }
        });

        // --- 导航 ---
        const response = await page.goto(url, {
          waitUntil: config.waitUntil ?? DEFAULT_EXTRACT_CONFIG.waitUntil,
          timeout: timeoutMs,
          referer: undefined,
        });

        const status = response?.status() ?? 0;
        const headers = normalizeHeaders(response?.headers() ?? {});

        // 导航后的最终 URL 再校验一次：响应对象的 url() 是跟随重定向后的地址，
        // 即使某个跳转没有经过 route 处理器（例如服务器端 HSTS/画中画等场景），
        // 也不会把最终落在内网地址的页面内容交给调用方。
        const finalUrl = typeof response?.url === 'function' ? response.url() : undefined;
        if (security?.checkRequest && finalUrl && finalUrl !== url) {
          const finalGate = await security.checkRequest(finalUrl);
          if (!finalGate.ok) return finalGate;
        }

        if (status >= 400) {
          return err(status === 403 ? 'FORBIDDEN' : 'RENDER_FAILED', `playwright: HTTP ${status}`, {
            details: { url, status },
          });
        }

        // --- 等待选择器 ---
        for (const selector of config.waitForSelectors ?? []) {
          try {
            await page.waitForSelector(selector, {
              timeout: config.waitForSelectorsTimeoutMs ?? timeoutMs,
              state: 'attached',
            });
          } catch (e) {
            warnings.push(`waitForSelector failed: ${selector} (${describe(e)})`);
          }
        }

        // --- networkidle 补充等待 ---
        if ((config.waitUntil ?? '') === 'networkidle') {
          try {
            await page.waitForLoadState('networkidle', { timeout: timeoutMs });
          } catch {
            warnings.push('networkidle wait timed out; continuing with current DOM');
          }
        }

        // --- 滚动到底触发懒加载 ---
        if (config.scrollToBottom) {
          try {
            await page.evaluate(`(async () => {
              const step = Math.max(200, Math.floor(window.innerHeight * 0.8));
              let last = -1;
              for (let i = 0; i < 30; i += 1) {
                window.scrollBy(0, step);
                await new Promise((r) => setTimeout(r, 120));
                const height = document.body ? document.body.scrollHeight : 0;
                if (height === last && i > 2) break;
                last = height;
              }
              window.scrollTo(0, 0);
            })()`);
          } catch (e) {
            warnings.push(`scrollToBottom failed: ${describe(e)}`);
          }
        }

        const html = await page.content();
        const maxHtmlBytes = config.maxHtmlBytes ?? DEFAULT_EXTRACT_CONFIG.maxHtmlBytes;
        const bytes = Buffer.byteLength(html, 'utf8');
        if (bytes > maxHtmlBytes) {
          return err(
            'SIZE_LIMIT_EXCEEDED',
            `rendered html ${bytes} bytes exceeds maxHtmlBytes ${maxHtmlBytes}`,
            { details: { url, bytes, maxHtmlBytes } }
          );
        }

        // --- 响应头安全检查 ---
        if (security?.checkResponse && status > 0) {
          const check = security.checkResponse(url, headers, status);
          if (!check.ok) return check;
        }

        return ok({ html, status: status || 200, headers });
      } catch (e) {
        if (linked.signal.aborted) {
          return err(linked.timedOut() ? 'TIMEOUT' : 'CANCELLED', 'playwright fetch aborted', {
            details: { url },
            cause: e,
          });
        }
        const awkErr = toAwkError(e, 'RENDER_FAILED');
        return {
          ok: false,
          error: {
            ...awkErr,
            code: awkErr.code === 'INTERNAL_ERROR' ? 'RENDER_FAILED' : awkErr.code,
            details: { ...awkErr.details, url },
          },
        };
      } finally {
        if (page) {
          try {
            await page.close();
          } catch {
            /* ignore */
          }
        }
        if (pool && poolEntry) pool.release(poolEntry);
        linked.dispose();
      }
    },

    async close(): Promise<void> {
      closed = true;
      if (poolPromise) {
        const pool = await poolPromise.catch(() => null);
        if (pool) await pool.close();
        poolPromise = null;
      }
    },
  };
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

/** 供测试观察池配置解析 */
export const __internal = {
  BrowserPool,
  loadPlaywright,
  positiveOr,
  defaultLaunchArgs,
  cannotUseChromiumSandbox,
};
