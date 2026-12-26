/**
 * @awk/extract — SPA 检测。
 *
 * 契约 §5:
 *   detectSpa(html) → { isSpa: boolean; confidence: number; evidence: string[] }
 *
 * 纯函数、无网络、无 DOM 依赖（正则扫描），因此可在任何运行时调用。
 * 设计要点:
 *   - 框架级标记 (`__NEXT_DATA__`, `__NUXT__`, `ng-version`, `data-reactroot`,
 *     `data-svelte-h`, `data-v-*`, `__SVELTEKIT__`, `_app/immutable`) 权重最高
 *   - 空壳容器 (`<div id="root"></div>` 无正文) 是强信号
 *   - 静态 HTML（大量正文、无框架标记）判 false
 */

import type { SpaDetectionResult } from './types.js';

interface Signal {
  /** 证据描述 */
  evidence: string;
  /** 权重 0-1 */
  weight: number;
  /** 框架标签 */
  framework: string;
}

interface Rule {
  framework: string;
  pattern: RegExp;
  weight: number;
  label: string;
}

/** 框架级硬信号 (出现即高置信) */
const HARD_RULES: readonly Rule[] = [
  {
    framework: 'next',
    pattern: /<script[^>]+id\s*=\s*["']__NEXT_DATA__["']/i,
    weight: 0.95,
    label: '__NEXT_DATA__',
  },
  {
    // React Server Components flight data is streamed as
    // `self.__next_f.push([...])` chunks, and the bootstrap script assigns to
    // `self.__next_f`. Requiring an `=` right after the name matched neither form.
    framework: 'next',
    pattern: /self[.]__next_f|__NEXT_DATA__/i,
    weight: 0.85,
    label: 'next-flight-data',
  },
  {
    framework: 'next',
    pattern: /\/_next\/static\//i,
    weight: 0.6,
    label: '/_next/static/',
  },
  {
    framework: 'nuxt',
    pattern: /window\.__NUXT__\s*=|__NUXT__\s*=/i,
    weight: 0.95,
    label: '__NUXT__',
  },
  {
    framework: 'nuxt',
    pattern: /\/_nuxt\//i,
    weight: 0.55,
    label: '/_nuxt/',
  },
  {
    framework: 'svelte',
    pattern: /\/_app\/immutable\//i,
    weight: 0.7,
    label: '/_app/immutable/',
  },
  {
    framework: 'svelte',
    pattern: /__SVELTEKIT__|sveltekit/i,
    weight: 0.8,
    label: '__SVELTEKIT__',
  },
  {
    framework: 'angular',
    pattern: /\bng-version\s*=/i,
    weight: 0.85,
    label: 'ng-version',
  },
  {
    framework: 'angular',
    pattern: /<app-root[\s>]/i,
    weight: 0.6,
    label: '<app-root>',
  },
  {
    framework: 'react',
    pattern: /data-reactroot\b/i,
    weight: 0.8,
    label: 'data-reactroot',
  },
  {
    framework: 'react',
    pattern: /data-reactid\s*=/i,
    weight: 0.7,
    label: 'data-reactid',
  },
  {
    framework: 'react',
    pattern: /__REACT_DEVTOOLS_GLOBAL_HOOK__/i,
    weight: 0.4,
    label: 'react-devtools-hook',
  },
  {
    framework: 'vue',
    pattern: /data-v-[0-9a-f]{6,}\b/i,
    weight: 0.75,
    label: 'data-v-*',
  },
  {
    framework: 'vue',
    pattern: /__VUE__|__VUE_DEVTOOLS_GLOBAL_HOOK__|createApp\(/i,
    weight: 0.6,
    label: '__VUE__',
  },
  {
    framework: 'svelte',
    pattern: /data-svelte-h\s*=/i,
    weight: 0.85,
    label: 'data-svelte-h',
  },
  {
    framework: 'svelte',
    pattern: /data-sveltekit-/i,
    weight: 0.7,
    label: 'data-sveltekit-*',
  },
  {
    framework: 'unknown',
    pattern: /<div[^>]+id\s*=\s*["'](?:root|app|__next|__nuxt|svelte)["'][^>]*>\s*<\/(?:div|app-root)>/i,
    weight: 0.55,
    label: 'empty-mount-point',
  },
  // Remix / React Router v7: `__remixContext` carries the hydrated route data
  // and appears on every server-rendered route, making it the strongest marker.
  // The built manifest and modulepreload links back it up.
  {
    framework: 'remix',
    pattern: /__remixContext/i,
    weight: 0.9,
    label: 'remix-context',
  },
  {
    framework: 'remix',
    pattern: /\/manifest-(?:web|version)\.js/i,
    weight: 0.85,
    label: 'remix-manifest',
  },
  {
    framework: 'remix',
    pattern: /<link[^>]+rel=["']modulepreload["']/i,
    weight: 0.5,
    label: 'remix-modulepreload',
  },
  // Astro: ships `astro-island` custom elements and its own runtime scripts.
  {
    framework: 'astro',
    pattern: /<astro-island[\s>]/i,
    weight: 0.85,
    label: 'astro-island',
  },
  {
    framework: 'astro',
    pattern: /\/\@astrojs\//i,
    weight: 0.7,
    label: 'astrojs-runtime',
  },
  // Qwik: resumability runtime, `q:container` / `q:render` markers.
  {
    framework: 'qwik',
    pattern: /<[a-z-]+[^>]*\sq:[a-z]+=/i,
    weight: 0.8,
    label: 'q-attribute',
  },
  {
    framework: 'qwik',
    pattern: /qwik\.js|\/qwik\//i,
    weight: 0.6,
    label: 'qwik-runtime',
  },
  // Solid: the compiled runtime namespaces its markers with `_$` / `data-hk`.
  {
    framework: 'solid',
    pattern: /_\$[A-Z]|\.solid-js|solid-js\//i,
    weight: 0.75,
    label: 'solid-runtime',
  },
  {
    framework: 'solid',
    pattern: /data-hk=/i,
    weight: 0.55,
    label: 'solid-hydration-key',
  },
  // Preact: preact-compat ships its own devtools hook and data attributes.
  {
    framework: 'preact',
    pattern: /__PREACT_DEVTOOLS__|preact(?:-compat)?(?:\/|\.js|")/i,
    weight: 0.75,
    label: 'preact-runtime',
  },
  // Lit: web-component base with `lit-element` / `lit-html` markers.
  {
    framework: 'lit',
    pattern: /lit(?:-element|-html)?(?:\/|\.js|")/i,
    weight: 0.7,
    label: 'lit-runtime',
  },
];

/** 弱信号 (辅助提权) */
const SOFT_RULES: readonly Rule[] = [
  {
    framework: 'unknown',
    pattern: /<noscript[^>]*>\s*(?:You need to enable JavaScript|Please enable JavaScript|enable JavaScript to)/i,
    weight: 0.35,
    label: 'js-required-notice',
  },
  {
    framework: 'unknown',
    pattern: /<script[^>]+src\s*=\s*["'][^"']*(?:chunk|bundle|vendor|runtime|main)\.[a-z0-9]+\.js/i,
    weight: 0.25,
    label: 'hashed-bundle-script',
  },
  {
    framework: 'unknown',
    pattern: /<script[^>]+type\s*=\s*["']module["']/i,
    weight: 0.15,
    label: 'module-script',
  },
  {
    framework: 'unknown',
    pattern: /hydrate|createRoot|mount\s*\(\s*document\./i,
    weight: 0.3,
    label: 'hydration-code',
  },
];

/** 判定正文过少的阈值 (去标签后的可见文本) */
const THIN_CONTENT_CHARS = 500;

/** 从 HTML 中抽取可见文本长度 (粗略: 去 script/style 后按标签剥离) */
export function visibleTextLength(html: string): number {
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length;
}

/** 统计正文段落数 (<p> 中文本 > 40 字符) */
function substantialParagraphs(html: string): number {
  const paragraphs = html.match(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi) ?? [];
  let count = 0;
  for (const p of paragraphs) {
    const text = p.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length >= 40) count += 1;
  }
  return count;
}

/** analyzeSpa 的结果: `detection` 即 detectSpa() 的公开返回形状; textLength 供内部复用 */
export interface SpaAnalysis {
  detection: SpaDetectionResult;
  textLength: number;
}

/**
 * 一次扫描同时得到 SPA 检测结果与可见文本长度 (detectSpa 的实现)。
 *
 * 置信度算法:
 *   - 硬信号取权重最大值 (不叠加, 避免同框架多证据虚高)
 *   - 其他框架的硬信号每个 +0.1 (最多 +0.2)
 *   - 软信号每个 +weight, 上限 +0.3
 *   - 正文稀薄 (可见文本 < 500) +0.25；有 >=3 个实质段落 -0.2
 *   - isSpa = confidence >= 0.5
 *
 * 流水线内部使用本函数, 这样 render:'auto' 的静态路径只需一次正文长度计算,
 * 并把同一份 detection 交给 shouldRender 与 extractFromHtml 复用。
 */
export function analyzeSpa(html: string): SpaAnalysis {
  if (typeof html !== 'string' || html.trim().length === 0) {
    return {
      detection: { isSpa: false, confidence: 0, evidence: [] },
      textLength: 0,
    };
  }

  const signals: Signal[] = [];
  for (const rule of HARD_RULES) {
    if (rule.pattern.test(html)) {
      signals.push({ evidence: `${rule.framework}:${rule.label}`, weight: rule.weight, framework: rule.framework });
    }
  }
  for (const rule of SOFT_RULES) {
    if (rule.pattern.test(html)) {
      signals.push({ evidence: `soft:${rule.label}`, weight: rule.weight, framework: rule.framework });
    }
  }

  const hardSignals = signals.filter((s) => !s.evidence.startsWith('soft:'));
  const softSignals = signals.filter((s) => s.evidence.startsWith('soft:'));

  let confidence = 0;
  if (hardSignals.length > 0) {
    const sorted = [...hardSignals].sort((a, b) => b.weight - a.weight);
    const primary = sorted[0];
    confidence = primary ? primary.weight : 0;
    // 其他框架的额外证据 (不同框架各 +0.1, 最多 +0.2)
    const otherFrameworks = new Set(
      sorted.slice(1).map((s) => s.framework).filter((f) => f !== primary?.framework)
    );
    confidence += Math.min(0.2, otherFrameworks.size * 0.1);
  }

  const softBoost = Math.min(
    0.3,
    softSignals.reduce((sum, s) => sum + s.weight, 0)
  );
  confidence += softBoost;

  // --- 正文厚度校正 ---
  const textLength = visibleTextLength(html);
  const paragraphs = substantialParagraphs(html);
  const evidence = signals.map((s) => s.evidence);

  if (textLength < THIN_CONTENT_CHARS) {
    confidence += 0.25;
    evidence.push(`thin-content:${textLength}chars`);
  } else if (textLength > 3000 && paragraphs >= 3) {
    confidence -= 0.2;
    evidence.push(`rich-content:${textLength}chars/${paragraphs}p`);
  }

  // 大量实质段落说明是静态文章，即使有框架标记也不该判 SPA
  if (paragraphs >= 8 && textLength > 2000) {
    confidence -= 0.15;
    evidence.push(`article-like:${paragraphs}p`);
  }

  confidence = Math.min(1, Math.max(0, Math.round(confidence * 1000) / 1000));

  return {
    detection: {
      isSpa: confidence >= 0.5,
      confidence,
      evidence,
    },
    textLength,
  };
}

/** 检测 HTML 是否为客户端渲染的 SPA (公开返回值形状保持不变) */
export function detectSpa(html: string): SpaDetectionResult {
  return analyzeSpa(html).detection;
}

/**
 * 是否应回退到浏览器渲染 (SPA 或正文过短)。
 *
 * `textLength` 是分析同一 HTML 时已经得到的 visibleTextLength(html); 传入时
 * 直接复用，不传则保持原有行为重新计算。
 */
export function shouldRender(
  html: string,
  detection?: SpaDetectionResult,
  minChars = 200,
  textLength?: number
): { should: boolean; reason: string; detection: SpaDetectionResult } {
  const result = detection ?? detectSpa(html);
  if (result.isSpa) {
    return { should: true, reason: 'spa-detected', detection: result };
  }
  const visible = textLength ?? visibleTextLength(html);
  if (visible < minChars) {
    return { should: true, reason: `thin-content:${visible}`, detection: result };
  }
  return { should: false, reason: 'static-ok', detection: result };
}
