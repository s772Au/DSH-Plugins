/**
 * Navigation policy for the scripted browser (`web_script`).
 *
 * The SSRF gate in `@awk/security` guards the *fetch* path. The browser path is
 * a separate way out of the process: `page.goto()` follows redirects itself,
 * accepts non-HTTP schemes, and can read `file://` URLs, so a model-authored
 * script could otherwise exfiltrate any local file or reach a LAN/metadata
 * service without ever passing the gate.
 *
 * This module enforces the part that needs no DNS — scheme, literal IP and
 * local-hostname policy — for every navigation the API performs. An optional
 * caller-supplied `allowUrl` hook adds the DNS-level check on top (the facade
 * injects the real security gate there).
 */

import { classifyIp, type AwkErrorCode } from '@awk/core';
import type { PwPage } from '../pw/types.js';
import { passThrough } from '../pw/types.js';

/** Result of a navigation policy decision; `ok: false` carries the refusal. */
export type NavigableDecision =
  | { ok: true }
  | { ok: false; code: AwkErrorCode; message: string };

/** Hostnames that can only name the local machine, a LAN or a metadata service. */
const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'localhost6',
  'localhost6.localdomain6',
  'ip6-localhost',
  'ip6-loopback',
  'ip6-localnet',
  'ip6-mcastprefix',
  'broadcasthost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.tencentyun.com',
]);

/** Suffixes that never name a public host. */
const LOCAL_HOSTNAME_SUFFIXES = ['.local', '.localhost', '.lan', '.home.arpa', '.internal'];

/** Schemes the scripted browser may navigate to. */
const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/** Whether a hostname denotes the local machine / LAN / metadata service. */
function isLocalHostname(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (h === '') return true;
  if (LOCAL_HOSTNAMES.has(h)) return true;
  if (LOCAL_HOSTNAME_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
  // A dotless name can only be resolved by a local search domain or mDNS.
  return !h.includes('.');
}

/** Whether a literal IP is loopback / private / link-local / reserved. */
function isBlockedAddress(ip: string): boolean {
  const cls = classifyIp(ip);
  if (!cls) return false;
  return cls.isLoopback || cls.isLinkLocal || cls.isMulticast || cls.isReserved || cls.isPrivate;
}

/**
 * Decide whether the scripted browser may navigate to `url`.
 *
 * Pure and synchronous (no DNS), so it runs before any browser work and cannot
 * be skipped by a caller that forgot the async hook.
 *
 * @param url - the target the script asked for.
 * @returns `{ok: true}` for a public http(s) URL, otherwise the refusal.
 */
export function assertNavigableUrl(url: string): NavigableDecision {
  if (typeof url !== 'string' || url.trim() === '') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'goto: url must be a non-empty string' };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // A relative URL is resolved by the caller's page context; only the scheme
    // policy can be applied here, and an unparseable absolute target is refused.
    if (/^[a-z][a-z0-9+.-]*:/i.test(url.trim())) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `goto: malformed URL "${url}"` };
    }
    return { ok: true };
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol.toLowerCase())) {
    return {
      ok: false,
      code: 'SCHEME_BLOCKED',
      message: `goto: scheme "${parsed.protocol}" is not allowed (only http/https)`,
    };
  }
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (rawHost === '') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `goto: URL has no host "${url}"` };
  }
  const literal = classifyIp(rawHost);
  if (literal) {
    if (isBlockedAddress(literal.parsed.normalized)) {
      return {
        ok: false,
        code: 'SSRF_BLOCKED',
        message: `goto: "${rawHost}" is a loopback/private/link-local address`,
      };
    }
    return { ok: true };
  }
  if (isLocalHostname(rawHost)) {
    return {
      ok: false,
      code: 'SSRF_BLOCKED',
      message: `goto: "${rawHost}" is a local/private hostname`,
    };
  }
  return { ok: true };
}

/** Options for the page-level request guard. */
export interface PageRouteGuardOptions {
  /** Async policy hook (the facade injects the SSRF gate here). */
  allowUrl?: (url: string) => Promise<boolean> | boolean;
  /** `strict` applies {@link assertNavigableUrl}; `permissive` only runs `allowUrl`. */
  policy?: 'strict' | 'permissive';
}

/** Schemes that are local to the browser and never cause a network dial. */
const LOCAL_SCHEMES = new Set(['data:', 'blob:']);

/**
 * Install a request-level navigation policy on a live page.
 *
 * `page.goto()` only decides about the URL it is given: Chromium follows the
 * redirect chain itself, and every click, XHR, fetch, sub-frame and script the
 * page issues is a new request the pre-navigation check never saw. If the gate
 * is only consulted before `goto`, a public URL that 302s to `http://127.0.0.1/`
 * (or to a metadata address) lands the browser on the internal document.
 *
 * This installs a catch-all page route, so every request is judged:
 *  - `http:`/`https:` — {@link assertNavigableUrl} (scheme + literal/private
 *    host rules) and then the injected async gate (DNS-level verdict);
 *  - `data:`/`blob:` — allowed, they are page-local and dial nothing;
 *  - anything else (`file:`, `javascript:`, `about:`, `chrome:`, `ftp:`) — aborted.
 *
 * Decisions are cached per URL for the life of the page, so a page with many
 * subresources costs one gate call per distinct URL rather than one per request.
 *
 * @param page - the Playwright page (only `route` is required).
 * @param opts - policy configuration.
 */
export async function installPageRouteGuard(
  page: Pick<PwPage, 'route'> | undefined,
  opts: PageRouteGuardOptions = {},
): Promise<void> {
  if (!page || typeof page.route !== 'function') return;
  const decisions = new Map<string, boolean>();

  const allows = async (url: string): Promise<boolean> => {
    const cached = decisions.get(url);
    if (cached !== undefined) return cached;
    let verdict: boolean;
    try {
      if (opts.policy !== 'permissive') {
        const policy = assertNavigableUrl(url);
        if (!policy.ok) {
          decisions.set(url, false);
          return false;
        }
      }
      if (opts.allowUrl) {
        try {
          verdict = (await opts.allowUrl(url)) === true;
        } catch {
          verdict = false;
        }
      } else {
        verdict = true;
      }
    } catch {
      verdict = false;
    }
    decisions.set(url, verdict);
    return verdict;
  };

  await page.route('**/*', async (route) => {
    let url = '';
    try {
      url = route.request().url();
    } catch {
      try { await passThrough(route); } catch { /* page gone */ }
      return;
    }
    let scheme = '';
    try {
      scheme = new URL(url).protocol.toLowerCase();
    } catch {
      // An absolute target we cannot parse is refused; a relative one cannot
      // reach this handler (the browser resolves it before requesting).
      try { await route.abort('blockedbyclient'); } catch { /* page gone */ }
      return;
    }
    try {
      if (LOCAL_SCHEMES.has(scheme)) {
        await passThrough(route);
        return;
      }
      if (scheme !== 'http:' && scheme !== 'https:') {
        await route.abort('blockedbyclient');
        return;
      }
      if (await allows(url)) {
        await passThrough(route);
        return;
      }
      await route.abort('blockedbyclient');
    } catch {
      /* the page or route was closed mid-flight */
    }
  });
}
