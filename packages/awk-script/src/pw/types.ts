/**
 * Structural subset of the Playwright API used by this package.
 *
 * Playwright is an *optional* peer dependency: importing its types here would
 * force it to be installed for `tsc` to pass. Declaring the tiny surface we
 * need keeps the package self-contained and lets tests run with a plain mock.
 * A real `Page` / `Browser` is assignable to these interfaces.
 */

export interface PwBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PwMouse {
  move(x: number, y: number, opts?: { steps?: number }): Promise<void>;
  down(opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>;
  up(opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>;
  click(
    x: number,
    y: number,
    opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number },
  ): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

export interface PwKeyboard {
  type(text: string, opts?: { delay?: number }): Promise<void>;
  press(key: string): Promise<void>;
  insertText(text: string): Promise<void>;
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}

export interface PwElementHandle {
  boundingBox(): Promise<PwBox | null>;
  click(opts?: Record<string, unknown>): Promise<void>;
  hover(opts?: Record<string, unknown>): Promise<void>;
  fill(value: string): Promise<void>;
  type(text: string, opts?: { delay?: number }): Promise<void>;
  press(key: string): Promise<void>;
  focus(): Promise<void>;
  textContent(): Promise<string | null>;
  innerText(): Promise<string>;
  innerHTML(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  isVisible(): Promise<boolean>;
  evaluate<T>(fn: string | ((el: unknown) => T), arg?: unknown): Promise<T>;
  scrollIntoViewIfNeeded(): Promise<void>;
  waitForElementState(state: 'visible' | 'hidden' | 'stable' | 'enabled' | 'disabled'): Promise<void>;
  dispose(): Promise<void>;
}

export interface PwConsoleMessage {
  type(): string;
  text(): string;
}

export interface PwRequest {
  url(): string;
  method(): string;
  headers(): Record<string, string>;
  failure(): { errorText?: string } | null;
  response(): Promise<PwResponse | null>;
  continue(opts?: Record<string, unknown>): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fulfill(opts?: { status?: number; body?: string; headers?: Record<string, string> }): Promise<void>;
  isNavigationRequest(): boolean;
  resourceType(): string;
}

export interface PwResponse {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  text(): Promise<string>;
  body(): Promise<Buffer>;
}

export interface PwRoute {
  request(): PwRequest;
  continue(opts?: Record<string, unknown>): Promise<void>;
  /**
   * Pass the request to the next matching handler (older page routes, then
   * context routes, then the network). Unlike `continue()`, this does **not**
   * mark the route handled. Optional for test doubles written against the
   * pre-fallback subset; real Playwright has had it since 1.20.
   */
  fallback?(opts?: Record<string, unknown>): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fulfill(opts?: { status?: number; body?: string; headers?: Record<string, string> }): Promise<void>;
}

/**
 * Continue a request **and** let later handlers see it.
 *
 * Playwright runs page routes before context routes and stops at the first
 * handler that calls `continue()`/`abort()`/`fulfill()`. Calling `continue()`
 * from the navigation guard therefore hid every request from the pool's
 * context-level resource blocker (and a user `interceptRequests` route hid it
 * from the navigation guard). `fallback()` chains to the next handler and
 * finally to the network.
 */
export async function passThrough(route: PwRoute): Promise<void> {
  if (typeof route.fallback === 'function') {
    await route.fallback();
    return;
  }
  await route.continue();
}

export interface PwPage {
  goto(
    url: string,
    opts?: { waitUntil?: string; timeout?: number },
  ): Promise<PwResponse | null>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  close(opts?: { runBeforeUnload?: boolean }): Promise<void>;
  isClosed(): boolean;
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  mouse: PwMouse;
  keyboard: PwKeyboard;
  evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
  waitForSelector(
    selector: string,
    opts?: { state?: 'attached' | 'visible' | 'hidden' | 'detached'; timeout?: number },
  ): Promise<PwElementHandle | null>;
  waitForTimeout(ms: number): Promise<void>;
  $(selector: string): Promise<PwElementHandle | null>;
  $$(selector: string): Promise<PwElementHandle[]>;
  locator(selector: string): PwLocator;
  screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<Buffer>;
  on(event: string, listener: (...args: never[]) => void): void;
  off(event: string, listener: (...args: never[]) => void): void;
  route(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: PwRoute) => void | Promise<void>,
  ): Promise<void>;
  unrouteAll(): Promise<void>;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  addCookies(cookies: Array<Record<string, unknown>>): Promise<void>;
  cookies(urls?: string | string[]): Promise<Array<Record<string, unknown>>>;
  bringToFront(): Promise<void>;
}

export interface PwLocator {
  click(opts?: Record<string, unknown>): Promise<void>;
  fill(value: string): Promise<void>;
  type(text: string, opts?: { delay?: number }): Promise<void>;
  press(key: string): Promise<void>;
  hover(opts?: Record<string, unknown>): Promise<void>;
  waitFor(opts?: { state?: string; timeout?: number }): Promise<void>;
  boundingBox(): Promise<PwBox | null>;
  count(): Promise<number>;
  first(): PwLocator;
}

export interface PwBrowserContext {
  newPage(): Promise<PwPage>;
  pages(): PwPage[];
  close(): Promise<void>;
  addInitScript(script: string | { content?: string }): Promise<void>;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  addCookies(cookies: Array<Record<string, unknown>>): Promise<void>;
  cookies(urls?: string | string[]): Promise<Array<Record<string, unknown>>>;
  newCDPSession(page: PwPage): Promise<PwCdpSession>;
  route(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: PwRoute) => void | Promise<void>,
  ): Promise<void>;
  unrouteAll(): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  browser(): PwBrowser | null;
}

export interface PwCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
  on(event: string, listener: (...args: never[]) => void): void;
  off(event: string, listener: (...args: never[]) => void): void;
}

export interface PwBrowser {
  newContext(opts?: Record<string, unknown>): Promise<PwBrowserContext>;
  newPage(opts?: Record<string, unknown>): Promise<PwPage>;
  close(): Promise<void>;
  isConnected(): boolean;
  version(): string;
  /**
   * Browser-level event subscription. Optional because the structural subset is
   * also satisfied by test doubles that never emit events; a real Playwright
   * `Browser` emits `disconnected` when the remote side goes away.
   */
  on?(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
  /**
   * Contexts already alive in the browser. `connectOverCDP` is required to
   * expose these: `browser.contexts()[0]` is the remote console's default
   * profile context (its logins/cookies live there).
   */
  contexts?(): PwBrowserContext[];
}

export interface PwBrowserType {
  launch(opts?: Record<string, unknown>): Promise<PwBrowser>;
  /** Playwright server attach (`pw.firefox.connect` / `pw.chromium.connect`). */
  connect(
    endpointOrOptions: string | Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<PwBrowser>;
  /** Chromium-only CDP attach (fingerprint consoles). */
  connectOverCDP?(
    endpoint: string,
    options?: Record<string, unknown>,
  ): Promise<PwBrowser>;
}

/** The slice of the `playwright` module we rely on. */
export interface PwModule {
  chromium: PwBrowserType;
  firefox?: PwBrowserType;
  webkit?: PwBrowserType;
}

/** True when a value looks like a usable Playwright module. */
export function isPwModule(value: unknown): value is PwModule {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { chromium?: { launch?: unknown } };
  return typeof candidate.chromium?.launch === 'function';
}
