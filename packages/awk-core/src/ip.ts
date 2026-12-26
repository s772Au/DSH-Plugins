/**
 * @awk/core — IP address parsing / CIDR matching / private-range detection.
 *
 * Security-critical: used by SSRF guards. Handles the classic bypass attempts:
 *   - dotted-quad with octal / hex / short forms   (0177.0.0.1, 0x7f.0.0.1, 127.1)
 *   - single 32-bit integer form                   (2130706433)
 *   - IPv6 IPv4-mapped / IPv4-compatible           (::ffff:127.0.0.1, ::127.0.0.1)
 *   - IPv6 NAT64 / 6to4 embedding private IPv4     (64:ff9b::7f00:1, 2002:7f00:0001::)
 *   - zone ids                                     (fe80::1%eth0)
 */

export type IpVersion = 4 | 6;

export interface ParsedIp {
  version: IpVersion;
  /** Normalized textual form (IPv4 dotted; IPv6 canonical lowercase compressed) */
  normalized: string;
  /** 16-byte representation for unified prefix math (IPv4 stored as IPv4-mapped) */
  bytes: Uint8Array;
}


/** True when the string contains only chars legal in an IPv6 literal. */
function looksLikeIpv6(s: string): boolean {
  return s.includes(':') || s.includes('.');
}

/**
 * Parse one inet_aton component: hex (0xNN), octal (0NNN), or decimal.
 * Returns null when malformed (e.g. "09" is not a valid octal).
 */
function parseInetComponent(raw: string): number | null {
  if (raw === '') return null;
  if (/^0x[0-9a-f]+$/i.test(raw)) {
    const v = Number.parseInt(raw.slice(2), 16);
    return Number.isFinite(v) ? v : null;
  }
  if (/^0[0-7]*$/.test(raw)) {
    // leading-zero form is octal; "0" alone is 0
    return raw === '0' ? 0 : Number.parseInt(raw.slice(1), 8);
  }
  if (/^[1-9]\d*$/.test(raw)) return Number.parseInt(raw, 10);
  return null;
}

/**
 * Parse an IPv4 address with full inet_aton semantics, which is what the
 * classic SSRF bypasses rely on:
 *
 *   1 part   "2130706433" / "0x7f000001"  → 32-bit value
 *   2 parts  "127.1"                      → a.b32
 *   3 parts  "127.0.1"                    → a.b.c16
 *   4 parts  "0177.0.0.1" / "0x7f.0.0.1"  → a.b.c.d (octal/hex per part)
 *
 * Returns the 4 bytes, or null if invalid.
 */
export function parseIpv4(input: string): number[] | null {
  const s = input.trim();
  if (!s) return null;

  // A single bare token may be a 32-bit number in decimal/hex/octal.
  if (!s.includes('.')) {
    const v = parseInetComponent(s);
    if (v === null || v < 0 || v > 0xffffffff) return null;
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }

  const rawParts = s.split('.');
  if (rawParts.length < 2 || rawParts.length > 4) return null;

  const nums: number[] = [];
  for (const part of rawParts) {
    const v = parseInetComponent(part);
    if (v === null || v < 0) return null;
    nums.push(v);
  }

  // Ranges per inet_aton: last component fills the remaining bytes.
  let value: number;
  switch (nums.length) {
    case 1: {
      const [a] = nums as [number];
      if (a > 0xffffffff) return null;
      value = a;
      break;
    }
    case 2: {
      const [a, b] = nums as [number, number];
      if (a > 0xff || b > 0xffffff) return null;
      value = (a << 24) | b;
      break;
    }
    case 3: {
      const [a, b, c] = nums as [number, number, number];
      if (a > 0xff || b > 0xff || c > 0xffff) return null;
      value = (a << 24) | (b << 16) | c;
      break;
    }
    default: {
      const [a, b, c, d] = nums as [number, number, number, number];
      if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
      value = (a << 24) | (b << 16) | (c << 8) | d;
      break;
    }
  }

  // >>> keeps the value unsigned for values >= 2^31
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** Expand '::' and parse an IPv6 literal into 16 bytes. Null if invalid. */
export function parseIpv6(input: string): number[] | null {
  let s = input.trim().toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (!s.includes(':')) return null;

  // Split trailing IPv4 (e.g. ::ffff:127.0.0.1) into two hex groups
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = (((v4[0] as number) << 8) | (v4[1] as number)).toString(16);
    const lo = (((v4[2] as number) << 8) | (v4[3] as number)).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonCount = (s.match(/::/g) ?? []).length;
  if (doubleColonCount > 1) return null;

  let head: string[];
  let tailGroups: string[];
  if (doubleColonCount === 1) {
    const [h, t] = s.split('::') as [string, string];
    head = h === '' ? [] : h.split(':');
    tailGroups = t === '' ? [] : t.split(':');
    const missing = 8 - head.length - tailGroups.length;
    if (missing < 1) return null;
    const groups = [...head, ...new Array<string>(missing).fill('0'), ...tailGroups];
    return groupsToBytes(groups);
  }

  const groups = s.split(':');
  if (groups.length !== 8) return null;
  return groupsToBytes(groups);
}

function groupsToBytes(groups: string[]): number[] | null {
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = Number.parseInt(g, 16);
    bytes.push((v >> 8) & 0xff, v & 0xff);
  }
  return bytes;
}

/** Unified parse: detects version, normalizes, and produces 16 canonical bytes. */
export function parseIp(input: string): ParsedIp | null {
  const s = input.trim();
  if (!s) return null;

  // Try IPv4 first when it has no colon (covers int/octal/hex/short forms too).
  if (!s.includes(':')) {
    const v4 = parseIpv4(s);
    if (v4) {
      const bytes = new Uint8Array(16);
      // store as IPv4-mapped so prefix math is uniform
      bytes[10] = 0xff;
      bytes[11] = 0xff;
      bytes[12] = v4[0] as number;
      bytes[13] = v4[1] as number;
      bytes[14] = v4[2] as number;
      bytes[15] = v4[3] as number;
      return { version: 4, normalized: v4.join('.'), bytes };
    }
    return null;
  }

  if (!looksLikeIpv6(s)) return null;
  const v6 = parseIpv6(s);
  if (!v6) return null;
  return { version: 6, normalized: compressIpv6(v6), bytes: Uint8Array.from(v6) };
}

function compressIpv6(bytes: number[]): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] as number) << 8) | (bytes[i + 1] as number));

  // find longest zero run
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(':');

  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${head}::${tail}`;
}

/** CIDR prefix length → byte mask */
function maskFor(version: IpVersion, prefix: number): { bytes: Uint8Array; offset: number } {
  // IPv4 is stored offset 12 (IPv4-mapped). Note prefix applies to the 32-bit v4 space.
  const offset = version === 4 ? 12 : 0;
  const total = version === 4 ? 32 : 128;
  const p = Math.max(0, Math.min(total, prefix));
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const bitStart = i * 8;
    if (version === 4) {
      // shift prefix into the mapped position
      const relBit = bitStart - 96;
      if (relBit < 0) {
        bytes[i] = 0xff;
      } else if (relBit >= p) {
        bytes[i] = 0;
      } else if (relBit + 8 <= p) {
        bytes[i] = 0xff;
      } else {
        bytes[i] = (0xff << (8 - (p - relBit))) & 0xff;
      }
    } else {
      if (bitStart >= p) bytes[i] = 0;
      else if (bitStart + 8 <= p) bytes[i] = 0xff;
      else bytes[i] = (0xff << (8 - (p - bitStart))) & 0xff;
    }
  }
  return { bytes, offset };
}

/** Does `ip` fall inside `cidr` (e.g. "10.0.0.0/8" or "fc00::/7")? */
export function ipInCidr(ip: string, cidr: string): boolean {
  const slash = cidr.lastIndexOf('/');
  if (slash === -1) {
    const a = parseIp(ip);
    const b = parseIp(cidr);
    return a !== null && b !== null && a.normalized === b.normalized;
  }
  const netPart = cidr.slice(0, slash);
  const prefixStr = cidr.slice(slash + 1);
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix)) return false;

  const net = parseIp(netPart);
  const addr = parseIp(ip);
  if (!net || !addr) return false;
  // A v4 address can match a v4-mapped v6 network and vice versa; both are stored
  // mapped, so compare over the full 16 bytes using the network's own version mask.
  const { bytes: mask } = maskFor(net.version, prefix);

  for (let i = 0; i < 16; i++) {
    const m = mask[i] as number;
    if (((net.bytes[i] as number) & m) !== ((addr.bytes[i] as number) & m)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Private / special ranges
// ---------------------------------------------------------------------------

/** Ranges that must never be reachable from AWK fetches (unless explicitly allowed). */
export const BLOCKED_V4_CIDRS: readonly string[] = Object.freeze([
  '0.0.0.0/8',        // "this network"
  '10.0.0.0/8',       // RFC1918
  '100.64.0.0/10',    // CGNAT (RFC6598)
  '127.0.0.0/8',      // loopback
  '169.254.0.0/16',   // link-local
  '172.16.0.0/12',    // RFC1918
  '192.0.0.0/24',     // IETF protocol assignments
  '192.0.2.0/24',     // TEST-NET-1
  '192.88.99.0/24',   // 6to4 relay anycast
  '192.168.0.0/16',   // RFC1918
  '198.18.0.0/15',    // benchmarking
  '198.51.100.0/24',  // TEST-NET-2
  '203.0.113.0/24',   // TEST-NET-3
  '224.0.0.0/4',      // multicast
  '240.0.0.0/4',      // reserved
  '255.255.255.255/32',
]);

export const BLOCKED_V6_CIDRS: readonly string[] = Object.freeze([
  '::/128',           // unspecified
  '::1/128',          // loopback
  '::ffff:0:0/96',    // IPv4-mapped
  '::/96',            // IPv4-compatible (deprecated)
  '64:ff9b::/96',     // NAT64
  '64:ff9b:1::/48',   // local-use NAT64
  '100::/64',         // discard-only
  '2001::/32',        // Teredo
  '2001:db8::/32',    // documentation
  '2002::/16',        // 6to4
  'fc00::/7',         // ULA
  'fe80::/10',        // link-local
  'ff00::/8',         // multicast
]);

export const LOOPBACK_V4_CIDRS: readonly string[] = Object.freeze(['127.0.0.0/8']);
export const LOOPBACK_V6_CIDRS: readonly string[] = Object.freeze(['::1/128']);

// ---------------------------------------------------------------------------
// Precompiled CIDR tables (built once at module load; see classifyIp)
// ---------------------------------------------------------------------------

// The ranges above are module-level constants, so classifyIp used to re-parse
// the same CIDR strings and rebuild their masks on every call (23 CIDR checks
// for a public IPv4 address, each re-parsing both sides). Compile them once
// instead. Masks MUST come from maskFor(): it is the single definition of
// IPv4-mapped / prefix / non-byte-aligned mask semantics used by ipInCidr, so
// compiled matches are bit-identical to the public per-call path.

interface CompiledCidr {
  readonly net: Uint8Array;
  readonly mask: Uint8Array;
}

function compileCidr(cidr: string): CompiledCidr {
  const slash = cidr.lastIndexOf('/');
  if (slash === -1) throw new Error(`compileCidr: missing prefix length in "${cidr}"`);
  const net = parseIp(cidr.slice(0, slash));
  const prefix = Number(cidr.slice(slash + 1));
  if (!net || !Number.isInteger(prefix)) throw new Error(`compileCidr: invalid CIDR "${cidr}"`);
  return { net: net.bytes, mask: maskFor(net.version, prefix).bytes };
}

function compileCidrs(cidrs: readonly string[]): readonly CompiledCidr[] {
  return cidrs.map(compileCidr);
}

// Same 16-byte masked comparison as ipInCidr, against the precompiled net/mask.
function matchesCompiled(parsed: ParsedIp, compiled: CompiledCidr): boolean {
  const b = parsed.bytes;
  const n = compiled.net;
  const m = compiled.mask;
  for (let i = 0; i < 16; i++) {
    const maskByte = m[i] as number;
    if (((n[i] as number) & maskByte) !== ((b[i] as number) & maskByte)) return false;
  }
  return true;
}

function matchesAny(parsed: ParsedIp, compiled: readonly CompiledCidr[]): boolean {
  for (let i = 0; i < compiled.length; i++) {
    if (matchesCompiled(parsed, compiled[i] as CompiledCidr)) return true;
  }
  return false;
}

// Like matchesAny, but for the optional IPv4 embedded inside an IPv6 literal.
function matchesAnyFor(parsed: ParsedIp | null, compiled: readonly CompiledCidr[]): boolean {
  return parsed !== null && matchesAny(parsed, compiled);
}

const COMPILED_BLOCKED_V4 = compileCidrs(BLOCKED_V4_CIDRS);
const COMPILED_BLOCKED_V6 = compileCidrs(BLOCKED_V6_CIDRS);
const COMPILED_LOOPBACK_V4 = compileCidrs(LOOPBACK_V4_CIDRS);
const COMPILED_LOOPBACK_V6 = compileCidrs(LOOPBACK_V6_CIDRS);
const COMPILED_LINK_LOCAL_V4 = compileCidrs(['169.254.0.0/16']);
const COMPILED_LINK_LOCAL_V6 = compileCidrs(['fe80::/10']);
const COMPILED_MULTICAST_V4 = compileCidrs(['224.0.0.0/4']);
const COMPILED_MULTICAST_V6 = compileCidrs(['ff00::/8']);
const COMPILED_PRIVATE_V4 = compileCidrs(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']);
// v6 transit forms also treat an embedded loopback as "private" (isLoopback is ORed in too).
const COMPILED_PRIVATE_V4_EMBEDDED = compileCidrs([
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '127.0.0.0/8',
]);
const COMPILED_PRIVATE_V6 = compileCidrs(['fc00::/7']);

export interface IpClassification {
  parsed: ParsedIp;
  isPrivate: boolean;
  isLoopback: boolean;
  isLinkLocal: boolean;
  isMulticast: boolean;
  isReserved: boolean;
  /** IPv4 embedded inside IPv6 (mapped / compatible / NAT64 / 6to4) */
  embeddedV4?: string;
}

/** Extract an embedded IPv4 from IPv6 transitional forms, if present. */
export function extractEmbeddedIpv4(parsed: ParsedIp): string | null {
  if (parsed.version !== 6) return null;
  const b = parsed.bytes;
  const at = (i: number): number => b[i] ?? 0;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);

  // ::ffff:a.b.c.d  (IPv4-mapped, bytes 10,11 = 0xff)
  if (zero(0, 10) && at(10) === 0xff && at(11) === 0xff) {
    return `${at(12)}.${at(13)}.${at(14)}.${at(15)}`;
  }
  // ::a.b.c.d  (IPv4-compatible, deprecated but still reachable in some stacks)
  if (zero(0, 12) && !(at(12) === 0 && at(13) === 0 && at(14) === 0 && at(15) <= 1)) {
    return `${at(12)}.${at(13)}.${at(14)}.${at(15)}`;
  }
  // 64:ff9b::a.b.c.d (NAT64 well-known prefix)
  if (at(0) === 0x00 && at(1) === 0x64 && at(2) === 0xff && at(3) === 0x9b && zero(4, 12)) {
    return `${at(12)}.${at(13)}.${at(14)}.${at(15)}`;
  }
  // 2002:V4V4::/16 (6to4 embeds the v4 in bytes 2..5)
  if (at(0) === 0x20 && at(1) === 0x02) {
    return `${at(2)}.${at(3)}.${at(4)}.${at(5)}`;
  }
  return null;
}

export function classifyIp(input: string): IpClassification | null {
  const parsed = parseIp(input);
  if (!parsed) return null;

  const embeddedV4 = extractEmbeddedIpv4(parsed) ?? undefined;
  const embedded = embeddedV4 ? parseIp(embeddedV4) : null;
  const isV4 = parsed.version === 4;

  const isLoopback = isV4
    ? matchesAny(parsed, COMPILED_LOOPBACK_V4)
    : matchesAny(parsed, COMPILED_LOOPBACK_V6) || matchesAnyFor(embedded, COMPILED_LOOPBACK_V4);

  const isLinkLocal = isV4
    ? matchesAny(parsed, COMPILED_LINK_LOCAL_V4)
    : matchesAny(parsed, COMPILED_LINK_LOCAL_V6) || matchesAnyFor(embedded, COMPILED_LINK_LOCAL_V4);

  const isMulticast = isV4
    ? matchesAny(parsed, COMPILED_MULTICAST_V4)
    : matchesAny(parsed, COMPILED_MULTICAST_V6) || matchesAnyFor(embedded, COMPILED_MULTICAST_V4);

  // "Private" = RFC1918 + CGNAT + ULA + loopback-adjacent special ranges
  const isPrivateCore = isV4
    ? matchesAny(parsed, COMPILED_PRIVATE_V4)
    : matchesAny(parsed, COMPILED_PRIVATE_V6) || matchesAnyFor(embedded, COMPILED_PRIVATE_V4_EMBEDDED);

  const isReserved =
    matchesAny(parsed, isV4 ? COMPILED_BLOCKED_V4 : COMPILED_BLOCKED_V6) ||
    matchesAnyFor(embedded, COMPILED_BLOCKED_V4);

  return {
    parsed,
    isPrivate: isPrivateCore || isLoopback || isLinkLocal,
    isLoopback,
    isLinkLocal,
    isMulticast,
    isReserved,
    ...(embeddedV4 ? { embeddedV4 } : {}),
  };
}
