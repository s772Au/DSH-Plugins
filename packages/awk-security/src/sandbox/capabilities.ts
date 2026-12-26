/**
 * @awk/security — host capability detection for the sandbox renderer.
 *
 * Detection is intentionally conservative: a capability is reported as
 * enforceable only when the *platform* provides the kernel primitives, not when
 * this process happens to be privileged. `buildLaunchPlan` then marks anything
 * the host cannot enforce as `degraded`, so callers never believe they got
 * isolation they did not.
 *
 * Platform matrix (CONTRACT.md §4 sandbox layer):
 *
 * | capability              | linux | darwin | win32 | other |
 * |-------------------------|-------|--------|-------|-------|
 * | Chromium sandbox        | yes   | yes    | yes*  | no    |
 * | mount/user namespaces   | yes   | no     | no    | no    |
 * | seccomp-bpf             | yes   | no     | no    | no    |
 * | read-only root fs       | yes   | no     | no    | no    |
 *
 * (*) Windows uses the Chromium job-object/AppContainer sandbox: real, but
 * weaker than the Linux user-namespace + seccomp stack. It is reported as
 * enforceable and the launch plan says so explicitly.
 */

import type { SandboxCapabilities } from './types.js';

const LINUX: Omit<SandboxCapabilities, 'platform'> = {
  canEnforceChromiumSandbox: true,
  canEnforceNamespaces: true,
  canEnforceSeccomp: true,
  canEnforceReadonlyRootFs: true,
};

const DARWIN: Omit<SandboxCapabilities, 'platform'> = {
  canEnforceChromiumSandbox: true,
  canEnforceNamespaces: false,
  canEnforceSeccomp: false,
  canEnforceReadonlyRootFs: false,
};

const WINDOWS: Omit<SandboxCapabilities, 'platform'> = {
  // Chromium's Windows sandbox (restricted token + job object) is enforced.
  canEnforceChromiumSandbox: true,
  canEnforceNamespaces: false,
  canEnforceSeccomp: false,
  canEnforceReadonlyRootFs: false,
};

const UNSUPPORTED: Omit<SandboxCapabilities, 'platform'> = {
  canEnforceChromiumSandbox: false,
  canEnforceNamespaces: false,
  canEnforceSeccomp: false,
  canEnforceReadonlyRootFs: false,
};

/**
 * Detect what the current host can actually enforce.
 *
 * @param platform defaults to `process.platform`; pass an explicit value only
 *   from tests / cross-platform planning tools.
 */
export function detectCapabilities(platform: NodeJS.Platform = process.platform): SandboxCapabilities {
  switch (platform) {
    case 'linux':
      return { platform, ...LINUX };
    case 'darwin':
      return { platform, ...DARWIN };
    case 'win32':
      return { platform, ...WINDOWS };
    default:
      return { platform, ...UNSUPPORTED };
  }
}

/** Human-readable platform note used by the launch-plan checklist. */
export function platformNote(platform: NodeJS.Platform): string {
  switch (platform) {
    case 'linux':
      return 'Linux: user namespace + seccomp-bpf + 只读挂载可用';
    case 'darwin':
      return 'macOS: 仅 Chromium 沙箱；无 namespace/seccomp/只读根 fs';
    case 'win32':
      return 'Windows: Chromium job-object 受限沙箱；无 namespace/seccomp/只读根 fs';
    default:
      return `${platform}: 无已知隔离原语，全部降级`;
  }
}
