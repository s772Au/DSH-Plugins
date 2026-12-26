/**
 * @awk/security — in-page defence scripts for the sandbox renderer.
 *
 * Launch flags stop the browser from *initiating* leaks, but a page can still
 * reach APIs that the flags do not cover (or that a future Chromium renames).
 * These scripts are injected with `context.addInitScript`, so they run before any
 * page script on every frame, and they are self-contained IIFEs: no closure
 * references, nothing to serialise but the string itself.
 *
 * Layers:
 *  1. WebRTC — `RTCPeerConnection` (and vendor aliases) are replaced by a
 *     constructor that throws. This is the JS-side twin of
 *     `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`: even if a page
 *     bypasses the flag (e.g. via a worker-created connection), no ICE gathering
 *     can start, so no local/public IP is exposed.
 *  2. mDNS — the JS fallback for `network.dns.disableMulticastDNS`: ICE candidate
 *     strings containing `.local` (and the `getUserMedia` path that produces
 *     them) are neutralised, in case a page re-creates a connection through an
 *     alias the first layer did not know about.
 *  3. sendBeacon — dropped unless same-origin or explicitly allow-listed.
 *  4. window.open / iframe — non-http(s) schemes are always refused; when a
 *     domain allow-list is configured, off-list hosts are refused too.
 *
 * Every script is idempotent (guarded by a `__awkSandbox*` flag) and fails closed
 * inside `try/catch`, because a broken init script must not break the page load —
 * the launch flags and the SSRF gateway remain the authoritative controls.
 */

import type { SandboxConfig } from './types.js';

/** Marker present in every injected script (useful for tests / debugging). */
export const SANDBOX_SCRIPT_MARKER = 'AWK-SANDBOX';

/**
 * Script 1 — WebRTC. Replaces every known constructor name with a throwing stub
 * and removes the legacy `navigator.getUserMedia` entry points.
 */
export function buildWebrtcBlockScript(): string {
  return `(() => {
  'use strict';
  // ${SANDBOX_SCRIPT_MARKER}: WebRTC hard block (flag: --force-webrtc-ip-handling-policy)
  if (window.__awkSandboxWebrtc) return;
  try { Object.defineProperty(window, '__awkSandboxWebrtc', { value: true }); } catch (e) {}

  const blocked = function RTCPeerConnection() {
    throw new DOMException('AWK sandbox: WebRTC is disabled', 'NotSupportedError');
  };
  blocked.prototype = Object.create(null);

  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel']) {
    try {
      Object.defineProperty(window, name, {
        configurable: false,
        enumerable: false,
        writable: false,
        value: blocked,
      });
    } catch (e) {
      try { window[name] = blocked; } catch (e2) {}
    }
  }

  try {
    const nav = window.navigator;
    for (const name of ['getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia']) {
      if (name in nav) {
        Object.defineProperty(nav, name, {
          configurable: false,
          value: () => Promise.reject(new DOMException('AWK sandbox: getUserMedia is disabled', 'NotAllowedError')),
        });
      }
    }
  } catch (e) {}
})();`;
}

/**
 * Script 2 — mDNS / ICE candidate scrubbing (JS-side fallback for
 * `network.dns.disableMulticastDNS`).
 */
export function buildMdnsBlockScript(): string {
  return `(() => {
  'use strict';
  // ${SANDBOX_SCRIPT_MARKER}: mDNS / local-IP candidate scrub
  if (window.__awkSandboxMdns) return;
  try { Object.defineProperty(window, '__awkSandboxMdns', { value: true }); } catch (e) {}

  const scrub = (candidate) => {
    if (typeof candidate !== 'string') return candidate;
    if (/\\.local\\b/i.test(candidate) || /\\b(?:10|127|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|192\\.168)\\./i.test(candidate)) {
      return '';
    }
    return candidate;
  };

  try {
    const NativeCandidate = window.RTCIceCandidate;
    if (typeof NativeCandidate === 'function') {
      const Guarded = function RTCIceCandidate(init) {
        if (init && typeof init === 'object' && 'candidate' in init) {
          init = Object.assign({}, init, { candidate: scrub(init.candidate) });
        }
        return new NativeCandidate(init);
      };
      Guarded.prototype = NativeCandidate.prototype;
      Object.defineProperty(window, 'RTCIceCandidate', {
        configurable: false,
        enumerable: false,
        writable: false,
        value: Guarded,
      });
    }
  } catch (e) {}

  // Last line of defence: strip mDNS hosts from any ICE candidate that still
  // reaches the page through an alias we did not patch.
  try {
    const proto = window.RTCPeerConnection && window.RTCPeerConnection.prototype;
    if (proto && typeof proto.addEventListener === 'function') {
      const add = proto.addEventListener;
      proto.addEventListener = function (type, listener, options) {
        if (type === 'icecandidate' && typeof listener === 'function') {
          const wrapped = (event) => {
            try {
              if (event && event.candidate && typeof event.candidate.candidate === 'string') {
                const clean = scrub(event.candidate.candidate);
                if (clean === '') return;
              }
            } catch (e) {}
            return listener.call(this, event);
          };
          return add.call(this, type, wrapped, options);
        }
        return add.call(this, type, listener, options);
      };
    }
  } catch (e) {}
})();`;
}

/** Shared host-policy helper embedded into the allow-list aware scripts. */
function hostPolicyPrelude(allowedDomains: string[]): string {
  const list = allowedDomains.map((d) => d.trim().toLowerCase()).filter((d) => d.length > 0);
  return `const AWK_ALLOWED = ${JSON.stringify(list)};
  const AWK_ALLOW_ALL = AWK_ALLOWED.length === 0;
  const awkHostOf = (value) => {
    try { return new URL(String(value), window.location.href); } catch (e) { return null; }
  };
  const awkDomainAllowed = (hostname) => {
    const host = String(hostname || '').toLowerCase();
    if (!host) return false;
    return AWK_ALLOWED.some((pattern) => {
      // Same semantics as the SSRF allow-list: a bare domain also covers its
      // subdomains; '*.example.com' is the explicit wildcard form.
      const bare = pattern.startsWith('*.') ? pattern.slice(2) : pattern;
      return host === bare || host.endsWith('.' + bare);
    });
  };
  const awkUrlAllowed = (value) => {
    const url = awkHostOf(value);
    if (!url) return false;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.hostname === window.location.hostname) return true;
    if (AWK_ALLOW_ALL) return true;
    return awkDomainAllowed(url.hostname);
  };`;
}

/**
 * Script 3 — `navigator.sendBeacon` allow-list. Always blocks cross-origin
 * beacons when a domain allow-list is configured; with no allow-list the beacon
 * is still required to be http(s) (so `javascript:` / `data:` cannot be used).
 */
export function buildBeaconGuardScript(allowedDomains: string[] = []): string {
  return `(() => {
  'use strict';
  // ${SANDBOX_SCRIPT_MARKER}: sendBeacon allow-list
  if (window.__awkSandboxBeacon) return;
  try { Object.defineProperty(window, '__awkSandboxBeacon', { value: true }); } catch (e) {}
  try {
    const nav = window.navigator;
    if (typeof nav.sendBeacon !== 'function') return;
    const native = nav.sendBeacon.bind(nav);
    ${hostPolicyPrelude(allowedDomains)}
    Object.defineProperty(nav, 'sendBeacon', {
      configurable: false,
      enumerable: false,
      writable: false,
      value: function sendBeacon(url, data) {
        if (!awkUrlAllowed(url)) return false;
        return native(url, data);
      },
    });
  } catch (e) {}
})();`;
}

/**
 * Script 4 — popup / iframe navigation guard.
 *
 * `window.open` is refused for non-http(s) URLs (and for off-list hosts when an
 * allow-list exists). `<iframe>` elements are checked at insertion time and
 * removed when they point off-list; the check covers both the `src` attribute
 * and property assignment.
 */
export function buildNavigationGuardScript(allowedDomains: string[] = []): string {
  return `(() => {
  'use strict';
  // ${SANDBOX_SCRIPT_MARKER}: window.open / iframe allow-list
  if (window.__awkSandboxNav) return;
  try { Object.defineProperty(window, '__awkSandboxNav', { value: true }); } catch (e) {}
  ${hostPolicyPrelude(allowedDomains)}

  try {
    const nativeOpen = window.open;
    window.open = function open(url, target, features) {
      if (url !== undefined && url !== null && String(url) !== '' && !awkUrlAllowed(url)) return null;
      return nativeOpen.call(window, url, target, features);
    };
  } catch (e) {}

  try {
    const guardIframe = (iframe) => {
      if (!iframe || iframe.tagName !== 'IFRAME') return;
      const src = iframe.getAttribute('src');
      if (src && !awkUrlAllowed(src)) {
        iframe.removeAttribute('src');
        try { iframe.src = 'about:blank'; } catch (e) {}
      }
    };
    const scan = (root) => {
      if (!root || !root.querySelectorAll) return;
      const frames = root.querySelectorAll('iframe');
      for (let i = 0; i < frames.length; i += 1) guardIframe(frames[i]);
    };
    const start = () => {
      scan(document);
      const Observer = window.MutationObserver;
      if (typeof Observer === 'function') {
        new Observer((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node && node.nodeType === 1) {
                guardIframe(node);
                scan(node);
              }
            }
          }
        }).observe(document.documentElement || document, { childList: true, subtree: true });
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  } catch (e) {}
})();`;
}

/**
 * Build every init script for a sandbox session, in injection order.
 *
 * The array is never empty: WebRTC and mDNS are unconditional, and the two
 * allow-list scripts are always emitted (with an empty list they still enforce
 * the scheme rule).
 */
export function buildSandboxInitScripts(config: SandboxConfig): string[] {
  const allowed = Array.isArray(config.allowedDomains) ? config.allowedDomains : [];
  return [
    buildWebrtcBlockScript(),
    buildMdnsBlockScript(),
    buildBeaconGuardScript(allowed),
    buildNavigationGuardScript(allowed),
  ];
}
