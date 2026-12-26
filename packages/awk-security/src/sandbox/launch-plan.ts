/**
 * @awk/security — sandbox launch-plan builder.
 *
 * `buildLaunchPlan` is a **pure function**: it takes a fully-normalised config and
 * the detected host capabilities and returns the exact argv/env a hardened
 * Chromium launch would use, plus an honest list of what the host cannot enforce
 * (`degraded`) and a human-readable self-check (`checklist`).
 *
 * Hard rules encoded here (CONTRACT.md §4 sandbox layer):
 *
 *  1. `--no-sandbox` is emitted **only** when `config.chromiumSandbox === false`.
 *     No isolation level, platform, or degraded capability ever silently turns the
 *     Chromium sandbox off — that would be a security regression disguised as a
 *     compatibility fix.
 *  2. Network egress is denied by default through Chromium's own resolver:
 *     `--host-resolver-rules=MAP * ~NOTFOUND` (plus `EXCLUDE` entries for an
 *     allowlist) and a `--proxy-server` placeholder that the caller must point at
 *     the real SSRF gateway. IP-literal navigation still needs the gateway, which
 *     is why the checklist says so out loud.
 *  3. Anything the *platform* cannot enforce (seccomp on win32/darwin, read-only
 *     root fs on win32/darwin, namespaces outside Linux, container-level isolation)
 *     is listed in `degraded`; `enforceable` is simply `degraded.length === 0`.
 */

import { err, ok, type AwkResult } from '@awk/core';
import { detectCapabilities } from './capabilities.js';
import { platformNote } from './capabilities.js';
import type {
  IsolationLevel,
  SandboxCapabilities,
  SandboxConfig,
  SandboxLaunchPlan,
  SandboxResourceLimits,
} from './types.js';

/** Placeholder proxy that discards traffic; replace with the real SSRF gateway. */
export const SANDBOX_PROXY_PLACEHOLDER = 'http://127.0.0.1:9';

/** Chromium features switched off for determinism / reduced attack surface. */
const DISABLED_FEATURES = [
  'MediaRouter',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'OptimizationHints',
  'Translate',
  'AutofillServerCommunication',
  'WebRtcAllowInputVolumeAdjustment',
] as const;

export const DEFAULT_SANDBOX_LIMITS: SandboxResourceLimits = {
  maxMemoryMb: 1024,
  maxCpuPercent: 50,
  maxOpenFiles: 256,
  maxProcesses: 32,
  maxOutputBytes: 50 * 1024 * 1024,
};

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  level: 'process',
  chromiumSandbox: true,
  readonlyRootFs: true,
  tmpfsPaths: [],
  allowedDomains: [],
  denyNetworkByDefault: true,
  seccompProfile: 'default',
  limits: { ...DEFAULT_SANDBOX_LIMITS },
  timeoutMs: 30_000,
  maxPages: 4,
};

const ISOLATION_LEVELS: readonly IsolationLevel[] = ['none', 'process', 'namespace', 'container'];
const SECCOMP_PROFILES = ['default', 'strict', 'custom'] as const;

/** Config accepted by `plan()` — `limits` may be a partial override. */
export type SandboxConfigInput = Partial<Omit<SandboxConfig, 'limits'>> & {
  limits?: Partial<SandboxResourceLimits>;
};

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/**
 * Merge a partial config over the defaults and validate it.
 *
 * Validation is explicit rather than silently clamped: a caller that asks for
 * `maxPages: 0` or `timeoutMs: -1` has a bug, and a browser that never launches
 * is a worse outcome than an `INVALID_ARGUMENT` up front.
 */
export function normaliseSandboxConfig(input?: SandboxConfigInput): AwkResult<SandboxConfig> {
  const raw = (input ?? {}) as SandboxConfigInput;

  if (raw.level !== undefined && !ISOLATION_LEVELS.includes(raw.level)) {
    return err('INVALID_ARGUMENT', `Invalid sandbox isolation level: ${String(raw.level)}`, {
      details: { field: 'level', allowed: ISOLATION_LEVELS },
    });
  }

  if (raw.seccompProfile !== undefined && !SECCOMP_PROFILES.includes(raw.seccompProfile)) {
    return err('INVALID_ARGUMENT', `Invalid seccomp profile: ${String(raw.seccompProfile)}`, {
      details: { field: 'seccompProfile', allowed: SECCOMP_PROFILES },
    });
  }

  if (raw.tmpfsPaths !== undefined && !isStringArray(raw.tmpfsPaths)) {
    return err('INVALID_ARGUMENT', 'tmpfsPaths must be an array of strings', {
      details: { field: 'tmpfsPaths' },
    });
  }

  if (raw.allowedDomains !== undefined && !isStringArray(raw.allowedDomains)) {
    return err('INVALID_ARGUMENT', 'allowedDomains must be an array of strings', {
      details: { field: 'allowedDomains' },
    });
  }

  for (const key of ['chromiumSandbox', 'readonlyRootFs', 'denyNetworkByDefault'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      return err('INVALID_ARGUMENT', `${key} must be a boolean`, { details: { field: key } });
    }
  }

  if (raw.maxPages !== undefined && !isPositiveInt(raw.maxPages)) {
    return err('INVALID_ARGUMENT', 'maxPages must be a positive integer', {
      details: { field: 'maxPages', value: raw.maxPages },
    });
  }

  if (raw.timeoutMs !== undefined && !isPositiveInt(raw.timeoutMs)) {
    return err('INVALID_ARGUMENT', 'timeoutMs must be a positive integer', {
      details: { field: 'timeoutMs', value: raw.timeoutMs },
    });
  }

  const limitsInput = raw.limits ?? {};
  const limitKeys: ReadonlyArray<keyof SandboxResourceLimits> = [
    'maxMemoryMb',
    'maxCpuPercent',
    'maxOpenFiles',
    'maxProcesses',
    'maxOutputBytes',
  ];
  for (const key of limitKeys) {
    const value = limitsInput[key];
    if (value !== undefined && !isPositiveInt(value)) {
      return err('INVALID_ARGUMENT', `limits.${key} must be a positive integer`, {
        details: { field: `limits.${key}`, value },
      });
    }
  }

  const limits: SandboxResourceLimits = { ...DEFAULT_SANDBOX_LIMITS, ...limitsInput };
  if (limits.maxCpuPercent > 100) {
    return err('INVALID_ARGUMENT', 'limits.maxCpuPercent must be <= 100', {
      details: { field: 'limits.maxCpuPercent', value: limits.maxCpuPercent },
    });
  }

  return ok({
    ...DEFAULT_SANDBOX_CONFIG,
    ...raw,
    tmpfsPaths: [...(raw.tmpfsPaths ?? DEFAULT_SANDBOX_CONFIG.tmpfsPaths)],
    allowedDomains: [...(raw.allowedDomains ?? DEFAULT_SANDBOX_CONFIG.allowedDomains)],
    seccompProfile: raw.seccompProfile ?? DEFAULT_SANDBOX_CONFIG.seccompProfile,
    limits,
  });
}

/** Chromium resolver rule that maps every host to NXDOMAIN. */
const DENY_ALL_RESOLVER_RULES = 'MAP * ~NOTFOUND';

function domainResolverRules(domains: string[]): string {
  const excludes = domains
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.length > 0)
    .map((d) => `EXCLUDE ${d}`);
  return [DENY_ALL_RESOLVER_RULES, ...excludes].join(', ');
}

/**
 * Build the launch plan. Pure: no I/O, no `process` reads beyond what the caller
 * already captured in `caps`/`config`.
 */
export function buildLaunchPlan(config: SandboxConfig, caps: SandboxCapabilities): SandboxLaunchPlan {
  const launchArgs: string[] = [
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--no-pings',
    '--mute-audio',
    '--disable-extensions',
    '--disable-breakpad',
    `--disable-features=${DISABLED_FEATURES.join(',')}`,
    // WebRTC: never send UDP outside the proxy (kills STUN/TURN IP leaks).
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Hard ceiling for the renderer's JS heap (Chromium flag, not an rlimit).
    `--js-flags=--max-old-space-size=${config.limits.maxMemoryMb}`,
  ];

  // --- Chromium sandbox: only an explicit opt-out may disable it. ------------
  if (!config.chromiumSandbox) {
    launchArgs.push('--no-sandbox');
  }

  // --- network ---------------------------------------------------------------
  const allowlist = config.allowedDomains;
  if (allowlist.length > 0) {
    launchArgs.push(`--host-resolver-rules=${domainResolverRules(allowlist)}`);
  } else if (config.denyNetworkByDefault) {
    launchArgs.push(`--host-resolver-rules=${DENY_ALL_RESOLVER_RULES}`);
    // Placeholder: callers must point this at the SSRF gateway (CONTRACT §4).
    launchArgs.push(`--proxy-server=${SANDBOX_PROXY_PLACEHOLDER}`);
  }

  // --- degraded: what this platform cannot enforce ---------------------------
  const degraded: string[] = [];

  if (config.chromiumSandbox && !caps.canEnforceChromiumSandbox) {
    degraded.push(`chromiumSandbox: ${caps.platform} 不支持 Chromium 沙箱`);
  }
  if (config.readonlyRootFs && !caps.canEnforceReadonlyRootFs) {
    degraded.push(`readonlyRootFs: ${caps.platform} 不支持只读根文件系统`);
  }
  if (config.seccompProfile !== undefined && !caps.canEnforceSeccomp) {
    degraded.push(`seccomp(${config.seccompProfile}): ${caps.platform} 不支持 seccomp-bpf`);
  }
  if ((config.level === 'namespace' || config.level === 'container') && !caps.canEnforceNamespaces) {
    degraded.push(`level=${config.level}: ${caps.platform} 不支持 mount/user namespace`);
  }
  if (config.level === 'container') {
    degraded.push('container: 容器级隔离需外部运行时 (docker/podman)，launch 参数无法强制');
  }

  // --- checklist -------------------------------------------------------------
  const checklist: string[] = [];
  checklist.push(
    config.chromiumSandbox
      ? 'Chromium 沙箱: 已启用'
      : 'Chromium 沙箱: 已按配置禁用 (--no-sandbox)',
  );
  checklist.push(
    caps.canEnforceChromiumSandbox || !config.chromiumSandbox
      ? `平台: ${caps.platform} — ${platformNote(caps.platform)}`
      : `平台: ${caps.platform} — Chromium 沙箱不可强制，降级`,
  );

  if (config.seccompProfile !== undefined) {
    checklist.push(
      caps.canEnforceSeccomp
        ? `seccomp: ${config.seccompProfile} (由容器/挂载层加载 profile)`
        : `seccomp: 平台不支持，降级 (${config.seccompProfile})`,
    );
  }

  checklist.push(
    config.readonlyRootFs
      ? caps.canEnforceReadonlyRootFs
        ? '只读根文件系统: 已启用 (由容器/挂载层执行)'
        : '只读根文件系统: 平台不支持，降级'
      : '只读根文件系统: 已按配置关闭',
  );

  const namespacesRequested = config.level === 'namespace' || config.level === 'container';
  if (namespacesRequested) {
    checklist.push(
      caps.canEnforceNamespaces
        ? `命名空间隔离: 可用 (level=${config.level})`
        : `命名空间隔离: 平台不支持，降级 (level=${config.level})`,
    );
  } else {
    checklist.push(`命名空间隔离: 未请求 (level=${config.level})`);
  }

  if (allowlist.length > 0) {
    checklist.push(`网络: 仅允许 ${allowlist.length} 个域名 (host-resolver-rules EXCLUDE)`);
  } else if (config.denyNetworkByDefault) {
    checklist.push(
      `网络: 默认拒绝出站 (host-resolver-rules)；proxy 占位 ${SANDBOX_PROXY_PLACEHOLDER} 需替换为真实 SSRF 网关`,
    );
  } else {
    checklist.push('网络: 允许出站 — 调用方必须经 SSRF 网关');
  }

  checklist.push('WebRTC: 已阻断非代理 UDP (force-webrtc-ip-handling-policy)');
  checklist.push('注入防护: WebRTC/mDNS/sendBeacon/window.open 由 initScripts 兜底');
  checklist.push(
    `资源限制: 内存 ${config.limits.maxMemoryMb}MB / CPU ${config.limits.maxCpuPercent}% / ` +
      `打开文件 ${config.limits.maxOpenFiles} / 进程 ${config.limits.maxProcesses} ` +
      '(CPU/文件/进程依赖外部 cgroup/rlimit)',
  );
  checklist.push(`输出上限: ${config.limits.maxOutputBytes} bytes，超限中止`);
  checklist.push(`渲染超时: ${config.timeoutMs}ms；最大并发页面: ${config.maxPages}`);
  checklist.push(
    config.tmpfsPaths.length > 0
      ? `可写临时目录: ${config.tmpfsPaths.join(', ')}`
      : '可写临时目录: 未配置',
  );

  const env: Record<string, string> = {
    AWK_SANDBOX_LEVEL: config.level,
    AWK_SANDBOX_CHROMIUM_SANDBOX: config.chromiumSandbox ? '1' : '0',
    AWK_SANDBOX_DENY_NETWORK: config.denyNetworkByDefault ? '1' : '0',
    AWK_SANDBOX_MAX_OUTPUT_BYTES: String(config.limits.maxOutputBytes),
  };
  if (config.tmpfsPaths.length > 0 && config.tmpfsPaths[0] !== undefined) {
    env['TMPDIR'] = config.tmpfsPaths[0];
    env['TMP'] = config.tmpfsPaths[0];
    env['TEMP'] = config.tmpfsPaths[0];
  }
  if (allowlist.length > 0) {
    env['AWK_SANDBOX_ALLOWED_DOMAINS'] = allowlist.join(',');
  }

  return {
    launchArgs,
    env,
    enforceable: degraded.length === 0,
    degraded,
    checklist,
  };
}

/**
 * Convenience: normalise + build, returning `INVALID_ARGUMENT` instead of throwing.
 *
 * `caps` defaults to this machine's detected capabilities: requiring the caller
 * to pass them was a footgun (omitting them crashed with a TypeError instead of
 * planning the sandbox).
 *
 * @param input - partial sandbox configuration.
 * @param caps - capability overrides; detected when omitted.
 * @returns the launch plan or a validation error.
 */
export function planSandbox(
  input: SandboxConfigInput | undefined,
  caps: SandboxCapabilities = detectCapabilities(),
): AwkResult<SandboxLaunchPlan> {
  const normalised = normaliseSandboxConfig(input);
  if (!normalised.ok) return normalised;
  return ok(buildLaunchPlan(normalised.value, caps));
}
