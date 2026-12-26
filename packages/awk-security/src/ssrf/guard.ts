/**
 * @awk/security — SSRF guard (CONTRACT.md §4).
 *
 * Design notes:
 *  - Low-level IP parsing / CIDR math / embedded-IPv4 extraction all come from
 *    `@awk/core` (`classifyIp`, `parseIp`, `ipInCidr`, `extractEmbeddedIpv4`).
 *    This module never re-implements them.
 *  - IPv4 obfuscation (decimal `2130706433`, octal `0177.0.0.1`, hex `0x7f.0.0.1`,
 *    short `127.1`) is normalised *twice*: first by the WHATWG URL parser, then by
 *    `parseIp` on the raw host — belt and braces, so a hostname that Node would
 *    still hand to a libc resolver is caught here too.
 *  - DNS rebinding: every answer returned by `lookup(host,{all:true})` is validated,
 *    and results are only cached when `dnsCacheTtlMs > 0`. The default of `0`
 *    means each check re-resolves.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  classifyIp,
  domainMatches,
  err,
  ipInCidr,
  ok,
  toAwkError,
  type AwkResult,
} from '@awk/core';
import type {
  LookupAddress,
  LookupFn,
  SsrfCheckResult,
  SsrfGuard,
  SsrfGuardConfig,
  SsrfGuardOptions,
} from '../interfaces.js';

export const DEFAULT_SSRF_CONFIG: SsrfGuardConfig = {
  allowedSchemes: ['http:', 'https:'],
  allowPrivateIps: false,
  allowLoopback: false,
  maxRedirects: 5,
  dnsCacheTtlMs: 0,
};

/** Hostnames that always denote the local machine. */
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
]);

/**
 * Cloud metadata service FQDNs. These resolve to link-local / otherwise
 * non-public addresses, so an ordinary DNS validation already blocks them; they
 * are listed explicitly because they are the names an SSRF payload reaches for
 * and must stay blocked even when local resolution is skipped.
 */
const METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.tencentyun.com',
  'metadata.azure.internal',
]);

/**
 * Suffixes that only ever name the local machine or a private network.
 *
 * `.internal` covers AWS/cloud internal zones (`ip-10-0-0-1.ec2.internal`);
 * `.local` / `.home.arpa` are mDNS/homenet names; `.lan` is the common
 * consumer-router convention. None of them can be a legitimate public target.
 */
const LOCAL_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.lan', '.home.arpa', '.internal'] as const;

/** What kind of non-public name a hostname is, if any. */
export type LocalHostnameKind = 'metadata' | 'loopback' | 'lan';

/**
 * Classify a hostname that names the local machine, a LAN, or a metadata service.
 *
 * This exists because `trustProxyResolver` deliberately skips the local DNS
 * answer (a fake-ip resolver returns a stub in a reserved range, so validating
 * that answer would block ordinary sites). Skipping DNS validation, however,
 * used to skip *every* hostname check as well: any name with no literal IP —
 * `metadata.google.internal`, `printer.local`, a dotless LAN name — became
 * fetchable whenever a proxy was configured. These categories are decided
 * statically from the name, before (and regardless of) resolution, so trusting
 * the exit's DNS never extends to trusting it with the operator's internal
 * network.
 *
 * @param host - hostname as it came out of the URL parser (a literal IP is not
 *   a hostname and is expected to be handled by the IP checks instead).
 * @returns the category, or `null` when the name is an ordinary public hostname.
 */
export function classifyLocalHostname(host: string): LocalHostnameKind | null {
  const h = unbracket(host).replace(/\.$/, '');
  if (h === '' || h.includes(':')) return null;
  if (METADATA_HOSTNAMES.has(h)) return 'metadata';
  if (LOCAL_HOSTNAMES.has(h) || h.endsWith('.localhost')) return 'loopback';
  if (LOCAL_HOSTNAME_SUFFIXES.some((suffix) => h.endsWith(suffix))) return 'lan';
  // A dotless single-label name is never a public DNS name: it is resolved by a
  // local search domain (or mDNS) and therefore points into the operator's LAN.
  if (!h.includes('.')) return 'lan';
  return null;
}

interface ResolvedHost {
  kind: 'literal' | 'hostname';
  /** Hostname lower-cased, or the raw literal when `kind === 'literal'`. */
  value: string;
  ips: string[];
}

function normaliseConfig(config: Partial<SsrfGuardConfig> | undefined): SsrfGuardConfig {
  const merged: SsrfGuardConfig = { ...DEFAULT_SSRF_CONFIG, ...(config ?? {}) };
  return {
    ...merged,
    allowedSchemes: (merged.allowedSchemes ?? DEFAULT_SSRF_CONFIG.allowedSchemes)
      .map((s) => (s.endsWith(':') ? s.toLowerCase() : `${s.toLowerCase()}:`)),
    allowCidrs: merged.allowCidrs ? [...merged.allowCidrs] : undefined,
    denyCidrs: merged.denyCidrs ? [...merged.denyCidrs] : undefined,
    domainAllowlist: merged.domainAllowlist ? [...merged.domainAllowlist] : undefined,
    domainBlocklist: merged.domainBlocklist ? [...merged.domainBlocklist] : undefined,
    dnsCacheTtlMs: Number.isFinite(merged.dnsCacheTtlMs) ? Math.max(0, merged.dnsCacheTtlMs) : 0,
    maxRedirects: Number.isFinite(merged.maxRedirects) ? Math.max(0, Math.floor(merged.maxRedirects)) : 5,
  };
}

/** Strip `[ ]` / zone id from a hostname as produced by `new URL()`. */
function unbracket(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const zone = h.indexOf('%');
  if (zone !== -1) h = h.slice(0, zone);
  return h;
}

/**
 * Pure, DNS-free IP/CIDR decision.
 *
 * Order of precedence:
 *   1. explicit `denyCidrs`
 *   2. explicit `allowCidrs`
 *   3. loopback / private / reserved classification
 *   4. embedded IPv4 inside IPv6 transitional forms (mapped / compatible / NAT64 / 6to4)
 */
export function isBlockedIp(ip: string, config: SsrfGuardConfig): boolean {
  const cfg = config;
  const cls = classifyIp(ip);
  if (!cls) return true; // unparseable ⇒ refuse

  const normalised = cls.parsed.normalized;

  for (const cidr of cfg.denyCidrs ?? []) {
    if (ipInCidrSafe(normalised, cidr)) return true;
  }

  // --- Classes that an allow-list must never un-block ----------------------
  // These run BEFORE `allowCidrs` on purpose. A broad entry such as
  // `0.0.0.0/0` used to short-circuit to "allowed" here, which re-exposed the
  // cloud metadata endpoint at 169.254.169.254 (link-local) and multicast.
  if (cls.isLinkLocal) return true;
  if (cls.isMulticast) return true;
  if (cls.isLoopback) return !cfg.allowLoopback;

  // An embedded IPv4 lives in a *different* address family than the outer IPv6,
  // so the allow-list must be checked against both representations. An embedded
  // private/loopback address is refused regardless of what the outer range says.
  const embedded = cls.embeddedV4;
  if (embedded !== undefined && embedded !== '') {
    const inner = classifyIp(embedded);
    if (inner) {
      if (inner.isLinkLocal || inner.isMulticast) return true;
      if (inner.isLoopback) return !cfg.allowLoopback;
    }
  }
  for (const cidr of cfg.allowCidrs ?? []) {
    if (ipInCidrSafe(normalised, cidr)) return false;
    if (embedded && ipInCidrSafe(embedded, cidr)) return false;
  }

  // RFC1918 / CGNAT / ULA (+ their embedded-IPv4 equivalents).
  if (cls.isPrivate) return !cfg.allowPrivateIps;

  // Everything else reserved: 0.0.0.0/8, TEST-NETs, 6to4 relay anycast, 240/4,
  // and for IPv6 ::/128, ::ffff:0:0/96, 64:ff9b::/96, 2002::/16, 100::/64,
  // 2001:db8::/32, Teredo.
  if (cls.isReserved) return true;

  // A "global" IPv6 can still smuggle a private IPv4 through NAT64 / 6to4 /
  // IPv4-compatible encodings that `classifyIp` did not flag as private.
  if (embedded) {
    const inner = classifyIp(embedded);
    if (inner) {
      if (inner.isLoopback) return !cfg.allowLoopback;
      if (inner.isLinkLocal || inner.isMulticast || inner.isReserved) return true;
      if (inner.isPrivate) return !cfg.allowPrivateIps;
    }
  }

  return false;
}

/** `ipInCidr` that treats a malformed CIDR as "no match" instead of throwing. */
function ipInCidrSafe(ip: string, cidr: string): boolean {
  try {
    return ipInCidr(ip, cidr);
  } catch {
    return false;
  }
}

/** Re-exported so downstream packages (`extract`/`anticrawl`) can reuse the guard helper. */
export { ipInCidr };

/** Tests whether `url`'s scheme is outside `allowed` (pure, no DNS). */
export function isBlockedScheme(url: string, allowed: string[]): boolean {
  let scheme: string;
  try {
    scheme = new URL(url).protocol.toLowerCase();
  } catch {
    // Even for unparseable URLs, sniff a leading `scheme:` so `file:///etc/passwd`
    // style inputs cannot slip through as "unknown".
    const m = /^([a-z][a-z0-9+.-]*):/i.exec(url.trim());
    if (!m) return true;
    scheme = `${(m[1] as string).toLowerCase()}:`;
  }
  const list = allowed.map((s) => (s.endsWith(':') ? s.toLowerCase() : `${s.toLowerCase()}:`));
  return !list.includes(scheme);
}

/** Reason string for a blocked IP, used in error details / messages. */
function describeBlock(ip: string): string {
  const cls = classifyIp(ip);
  if (!cls) return `unparseable IP "${ip}"`;
  const bits: string[] = [cls.parsed.version === 6 ? 'IPv6' : 'IPv4'];
  if (cls.isLoopback) bits.push('loopback');
  else if (cls.isLinkLocal) bits.push('link-local');
  else if (cls.isMulticast) bits.push('multicast');
  else if (cls.isReserved) bits.push('reserved');
  else if (cls.isPrivate) bits.push('private');
  if (cls.embeddedV4) bits.push(`embeds ${cls.embeddedV4}`);
  return `${bits.join(' ')} address`;
}

export function createSsrfGuard(config?: SsrfGuardOptions): SsrfGuard {
  const cfg = normaliseConfig(config);
  const injectedLookup = config?.lookup;

  const defaultLookup: LookupFn = async (hostname) => {
    const answers = await dnsLookup(hostname, { all: true });
    return answers.map((a) => ({ address: a.address, family: a.family }));
  };
  const resolve = injectedLookup ?? defaultLookup;

  interface CacheEntry {
    ips: string[];
    expiresAt: number;
  }
  const cache = new Map<string, CacheEntry>();

  function checkAllowedHost(host: string): AwkResult<void> {
    const allow = cfg.domainAllowlist ?? [];
    const deny = cfg.domainBlocklist ?? [];
    if (deny.length > 0 && deny.some((p) => domainMatches(host, p))) {
      return err('DOMAIN_BLOCKED', `Domain "${host}" is on the blocklist`, { details: { host, rule: 'domainBlocklist' } });
    }
    if (allow.length > 0 && !allow.some((p) => domainMatches(host, p))) {
      return err('DOMAIN_BLOCKED', `Domain "${host}" is not on the allowlist`, { details: { host, rule: 'domainAllowlist' } });
    }
    return ok(undefined);
  }

  async function resolveHost(host: string, signal?: AbortSignal): Promise<ResolvedHost> {
    if (isIP(host) !== 0) return { kind: 'literal', value: host, ips: [host] };

    // Any non-IP hostname may still be an obfuscated IPv4 literal.
    const parsed = classifyIp(host);
    if (parsed) return { kind: 'literal', value: parsed.parsed.normalized, ips: [parsed.parsed.normalized] };

    const key = host.toLowerCase();
    if (cfg.dnsCacheTtlMs > 0) {
      const hit = cache.get(key);
      if (hit && hit.expiresAt > Date.now()) return { kind: 'hostname', value: key, ips: hit.ips };
      if (hit) cache.delete(key);
    }

    // A proxy resolves hostnames itself, so the local answer is not the address
    // the connection will use. Under a fake-ip resolver that answer is a stub in a
    // reserved range, and denying on it blocks sites that are nowhere near it.
    // Literal IPs above still resolve to themselves and are still checked.
    if (cfg.trustProxyResolver === true) {
      // The exit resolves hostnames itself, and under a fake-IP resolver its
      // answer is a stub in a reserved range, so the *full* local IP policy
      // cannot apply here. Two categories still can and must:
      //
      //  - a name that resolves locally to loopback or link-local (e.g.
      //    `127.0.0.1.nip.io`, `*.localtest.me`, a cloud metadata alias) is an
      //    unambiguous attempt to reach this machine or a metadata service;
      //  - a local resolution failure proves nothing (the name may only exist at
      //    the exit), so it stays delegated rather than denied.
      //
      // Both decisions are made on this machine's answer, never on the proxy's.
      try {
        const answers = (await resolve(key)) as LookupAddress[];
        const localIps = answers
          .map((a) => unbracket(String(a?.address ?? '')))
          .filter((addr) => addr !== '');
        const hardBlocked = localIps.filter((ip) => {
          const cls = classifyIp(ip);
          return cls !== null && (cls.isLoopback || cls.isLinkLocal);
        });
        if (hardBlocked.length > 0) {
          return { kind: 'hostname', value: key, ips: hardBlocked };
        }
        return { kind: 'hostname', value: key, ips: [] };
      } catch {
        return { kind: 'hostname', value: key, ips: [] };
      }
    }

    const answers = await resolve(key);
    const ips: string[] = [];
    for (const a of answers as LookupAddress[]) {
      const addr = unbracket(String(a?.address ?? ''));
      if (addr) ips.push(addr);
    }
    if (ips.length === 0) {
      throw Object.assign(new Error(`DNS lookup for "${key}" returned no addresses`), { code: 'ENOTFOUND' });
    }

    if (cfg.dnsCacheTtlMs > 0) {
      cache.set(key, { ips, expiresAt: Date.now() + cfg.dnsCacheTtlMs });
    }
    return { kind: 'hostname', value: key, ips };
  }

  async function checkUrl(url: string, signal?: AbortSignal): Promise<AwkResult<SsrfCheckResult>> {
    try {
      if (typeof url !== 'string' || url.trim() === '') {
        return err('INVALID_ARGUMENT', 'URL must be a non-empty string', { details: { url } });
      }
      if (isBlockedScheme(url, cfg.allowedSchemes)) {
        let scheme = '';
        try {
          scheme = new URL(url).protocol;
        } catch {
          scheme = 'unknown';
        }
        return err('SCHEME_BLOCKED', `Scheme "${scheme}" is not allowed`, {
          details: { url, scheme, allowedSchemes: cfg.allowedSchemes },
        });
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        return err('INVALID_ARGUMENT', `Malformed URL: ${url}`, { details: { url } });
      }

      const rawHost = parsedUrl.hostname;
      const host = unbracket(rawHost);
      if (!host) {
        return err('INVALID_ARGUMENT', `URL has no host: ${url}`, { details: { url } });
      }

      const hostCheck = checkAllowedHost(host);
      if (!hostCheck.ok) return hostCheck as AwkResult<SsrfCheckResult>;

      // Names that can only point at the local machine, the LAN, or a cloud
      // metadata service are refused here, BEFORE `resolveHost` — so the answer
      // does not depend on whether local resolution runs (see
      // `classifyLocalHostname`). `allowLoopback` / `allowPrivateIps` keep
      // working as the operator's explicit opt-outs; metadata names have no
      // opt-out, matching the fact that a literal metadata IP is always blocked.
      // `classifyIp` returns `null` (not `undefined`) for a non-IP hostname, so
      // test it for truthiness: an `=== undefined` check silently skipped this
      // whole block and let `localhost` through to DNS.
      if (isIP(host) === 0 && !classifyIp(host)) {
        const kind = classifyLocalHostname(host);
        if (kind !== null) {
          const allowed =
            kind === 'loopback'
              ? cfg.allowLoopback === true
              : kind === 'lan'
                ? cfg.allowPrivateIps === true
                : false;
          if (!allowed) {
            const label =
              kind === 'metadata'
                ? 'is a cloud metadata endpoint'
                : kind === 'loopback'
                  ? 'resolves to the local machine'
                  : 'is a local/private hostname';
            return err('SSRF_BLOCKED', `Host "${host}" ${label}`, {
              details: { url, host, reason: `${kind}-hostname` },
            });
          }
        }
      }

      const resolved = await resolveHost(host, signal);
      if (signal?.aborted) {
        return err('CANCELLED', 'SSRF check aborted', { details: { url } });
      }

      for (const ip of resolved.ips) {
        if (isBlockedIp(ip, cfg)) {
          return err('SSRF_BLOCKED', `Blocked target ${ip} (${describeBlock(ip)}) for host "${host}"`, {
            details: { url, host, ip, resolvedIps: resolved.ips, reason: describeBlock(ip) },
          });
        }
      }

      return ok({ allowed: true, resolvedIps: resolved.ips });
    } catch (e) {
      // Only resolution can throw here; anything that is not a transport-level
      // code (e.g. a raw `ENOTFOUND` that looks AwkError-shaped) is DNS.
      const awkErr = toAwkError(e, 'DNS_ERROR');
      const transportCodes: ReadonlySet<string> = new Set([
        'DNS_ERROR',
        'NETWORK_ERROR',
        'TIMEOUT',
        'TLS_ERROR',
        'CONNECTION_REFUSED',
        'CANCELLED',
      ]);
      const code = transportCodes.has(awkErr.code) ? awkErr.code : 'DNS_ERROR';
      return err(code, `SSRF check failed for ${url}: ${awkErr.message}`, {
        details: { url, ...(awkErr.details ?? {}) },
        cause: awkErr.cause,
      });
    }
  }

  return {
    check: checkUrl,

    async checkRedirect(fromUrl: string, toUrl: string, hop: number): Promise<AwkResult<SsrfCheckResult>> {
      if (!Number.isFinite(hop) || hop < 1) {
        return err('INVALID_ARGUMENT', `Redirect hop must be a positive integer, got ${String(hop)}`);
      }
      if (hop > cfg.maxRedirects) {
        return err('REDIRECT_BLOCKED', `Redirect limit exceeded (${hop} > ${cfg.maxRedirects})`, {
          details: { fromUrl, toUrl, hop, maxRedirects: cfg.maxRedirects },
        });
      }
      const next = await checkUrl(toUrl);
      if (!next.ok) {
        // Surface redirect-context blocks as REDIRECT_BLOCKED while preserving the
        // underlying cause code in `details.causeCode` (contract demands the code
        // for a hop overflow; a blocked hop target is equally a redirect block).
        const cause = next.error;
        return err('REDIRECT_BLOCKED', `Redirect to ${toUrl} blocked: ${cause.message}`, {
          details: { fromUrl, toUrl, hop, causeCode: cause.code, ...(cause.details ?? {}) },
          cause: cause.cause,
        });
      }
      return next;
    },
  };
}
