/**
 * @awk/security — sandbox rendering types (CONTRACT.md §4, §7 "processIsolation").
 *
 * The sandbox layer is *declarative*: `plan()` computes what an isolated browser
 * launch would look like on this host, and `createSession()` only turns that plan
 * into a real Playwright launch when Playwright is available. Everything here is
 * data — no runtime behaviour — so the types can be imported by extract / script
 * / facade without pulling in Playwright.
 */

import type { AwkResult } from '@awk/core';

/** How much isolation the caller is asking for. */
export type IsolationLevel = 'none' | 'process' | 'namespace' | 'container';

export interface SandboxConfig {
  level: IsolationLevel; // 默认 'process'
  /** Chromium 原生沙箱；默认 true */
  chromiumSandbox: boolean;
  /** 只读根文件系统 */
  readonlyRootFs: boolean;
  /** 允许写临时目录 */
  tmpfsPaths: string[];
  /** 允许访问的域名 (空 = 全部经 SSRF 网关) */
  allowedDomains: string[];
  /** 网络默认拒绝出站 */
  denyNetworkByDefault: boolean;
  /** seccomp profile 名 */
  seccompProfile?: 'default' | 'strict' | 'custom';
  /** 资源限制 */
  limits: SandboxResourceLimits;
  /** 渲染超时 */
  timeoutMs: number;
  /** 最大并发页面 */
  maxPages: number;
}

export interface SandboxResourceLimits {
  maxMemoryMb: number; // 默认 1024
  maxCpuPercent: number; // 默认 50
  maxOpenFiles: number; // 默认 256
  maxProcesses: number; // 默认 32
  maxOutputBytes: number; // 默认 50MB
}

export interface SandboxLaunchPlan {
  /** 传给 browserType.launch 的参数 */
  launchArgs: string[];
  /** 环境变量 */
  env: Record<string, string>;
  /** 是否可在此平台真正生效 */
  enforceable: boolean;
  /** 未能强制执行的隔离项 (需调用方知晓) */
  degraded: string[];
  /** 人类可读自检清单 */
  checklist: string[];
}

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  canEnforceChromiumSandbox: boolean;
  canEnforceNamespaces: boolean;
  canEnforceSeccomp: boolean;
  canEnforceReadonlyRootFs: boolean;
}

export interface SandboxSession {
  readonly id: string;
  readonly config: SandboxConfig;
  /** 注入到页面的防护脚本 (WebRTC/DNS/mDNS 等) */
  readonly initScripts: string[];
  close(): Promise<void>;
}

export interface ISandboxRenderer {
  capabilities(): SandboxCapabilities;
  /** 构造启动计划 (纯函数，不启动浏览器) */
  plan(config?: Partial<SandboxConfig>): AwkResult<SandboxLaunchPlan>;
  /** 真正创建会话；Playwright 缺失时返回 NOT_IMPLEMENTED */
  createSession(config?: Partial<SandboxConfig>): Promise<AwkResult<SandboxSession>>;
  close(): Promise<void>;
}
