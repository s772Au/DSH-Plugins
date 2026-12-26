/**
 * @awk/security — HTML sanitizer (CONTRACT.md §4).
 *
 * Pure string implementation: no jsdom, no DOM shim, no regex-only "strip
 * everything" hack. A small hand-written tokenizer walks the markup, so it can
 * tell a real `<script>` from the text `<script>` inside an attribute value.
 *
 * Guarantees:
 *  - only allow-listed tags survive (everything else is unwrapped or dropped
 *    together with its content, depending on the tag);
 *  - only allow-listed attributes survive; every `on*` handler is removed;
 *  - URL attributes are scheme-checked after entity/whitespace normalisation,
 *    so `java&#9;script:`, `JaVaScRiPt:`, `\u0000javascript:` are all rejected;
 *  - attribute values are re-escaped on output, so a value can never break out
 *    of its quotes;
 *  - comments (and their contents) are removed.
 */

import { err, ok, type AwkResult } from '@awk/core';
import type { SanitizePolicy, SanitizeResult } from '../interfaces.js';

const DEFAULT_ALLOWED_TAGS = [
  'a', 'abbr', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'cite', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'ol', 'p', 'pre', 'q',
  'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'span', 'strike', 'strong', 'sub', 'summary',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr',
];

const DEFAULT_ALLOWED_ATTRIBUTES: Record<string, string[]> = {
  '*': ['id', 'class', 'title', 'lang', 'dir', 'role', 'aria-*', 'data-*', 'hidden'],
  a: ['href', 'name', 'target', 'rel', 'hreflang', 'type'],
  img: ['src', 'alt', 'width', 'height', 'loading', 'decoding', 'srcset', 'sizes'],
  blockquote: ['cite'],
  q: ['cite'],
  del: ['cite', 'datetime'],
  ins: ['cite', 'datetime'],
  time: ['datetime'],
  td: ['colspan', 'rowspan', 'headers'],
  th: ['colspan', 'rowspan', 'scope', 'headers', 'abbr'],
  col: ['span'],
  colgroup: ['span'],
  ol: ['start', 'reversed', 'type'],
  li: ['value'],
  details: ['open'],
  table: ['summary'],
};

export const DEFAULT_SANITIZE_POLICY: SanitizePolicy = {
  allowedTags: DEFAULT_ALLOWED_TAGS,
  allowedAttributes: DEFAULT_ALLOWED_ATTRIBUTES,
  allowedSchemes: ['http', 'https', 'mailto'],
  stripScripts: true,
  stripStyles: true,
  stripComments: true,
  maxLength: 5 * 1024 * 1024,
};

/**
 * Raw-text elements: the tokenizer already consumed their body verbatim, so
 * their content is always discarded.
 */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'plaintext']);

/**
 * Elements with fallback content: the body is discarded, but only when a
 * matching close tag exists — otherwise a lone `<iframe>` would swallow the
 * whole page.
 */
const FALLBACK_CONTENT_TAGS = new Set([
  'iframe', 'object', 'embed', 'form', 'noscript', 'template', 'svg', 'math', 'applet', 'frame',
  'frameset', 'audio', 'video', 'canvas', 'map', 'select', 'button', 'head',
]);

/** Every tag whose content we discard. */
const DROP_CONTENT_TAGS = new Set([...RAW_TEXT_TAGS, ...FALLBACK_CONTENT_TAGS]);

/** Void elements: never have a closing tag. */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source',
  'track', 'wbr',
]);

/** Attributes carrying URLs — scheme-checked. */
const URL_ATTRIBUTES = new Set([
  'href', 'src', 'action', 'formaction', 'poster', 'cite', 'background', 'data', 'srcset',
  'xlink:href', 'longdesc', 'usemap', 'codebase', 'ping', 'manifest',
]);

const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file', 'blob', 'filesystem', 'about', 'jar']);

interface Attribute {
  name: string;
  value: string | null;
  raw: string;
}

interface TagToken {
  kind: 'tag';
  name: string;
  attributes: Attribute[];
  selfClosing: boolean;
  closing: boolean;
  /**
   * For non-void opening tags: whether a matching `</name>` exists later in the
   * document. Malformed markup (`<iframe>` with no close) must not swallow the
   * remainder of the page when we discard the element's content.
   */
  closeAhead: boolean;
  raw: string;
}

interface TextToken {
  kind: 'text' | 'comment' | 'doctype' | 'cdata';
  raw: string;
}

type Token = TagToken | TextToken;

const TAG_NAME_RE = /[A-Za-z][A-Za-z0-9:_-]*/y;
const ATTR_NAME_RE = /[^\s"'>/=]+/y;

function tokenize(html: string): Token[] {
  const tokens: Token[] = [];
  const src = html;
  const lower = src.toLowerCase();
  let i = 0;
  let textStart = 0;

  // Closing-tag offsets per name, collected in one pass. The tokenizer used to
  // answer "does this tag have a matching close?" with `lower.indexOf()` over the
  // whole remaining document for every opening tag, which is quadratic: 15000
  // unclosed <div>s took ~1.1s. A sorted offset list plus a moving cursor answers
  // the same question in amortised O(1).
  const closeOffsets = new Map<string, number[]>();
  {
    const re = /<\/([a-z][a-z0-9:_-]*)\s*>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(lower)) !== null) {
      const name = m[1];
      if (name === undefined) continue;
      const list = closeOffsets.get(name);
      if (list === undefined) closeOffsets.set(name, [m.index]);
      else list.push(m.index);
    }
  }
  /** Cursor per tag name into `closeOffsets`, advanced monotonically. */
  const closeCursor = new Map<string, number>();
  /** Whether a closing tag for `name` exists at or after `from`. */
  const hasCloseAhead = (name: string, from: number): boolean => {
    const list = closeOffsets.get(name);
    if (list === undefined || list.length === 0) return false;
    let cursor = closeCursor.get(name) ?? 0;
    // Skip entries already behind the scan position.
    while (cursor < list.length && (list[cursor] as number) < from) cursor++;
    closeCursor.set(name, cursor);
    return cursor < list.length;
  };

  const flushText = (end: number): void => {
    if (end > textStart) tokens.push({ kind: 'text', raw: src.slice(textStart, end) });
  };

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;

    // Comment
    if (src.startsWith('<!--', lt)) {
      flushText(lt);
      const end = src.indexOf('-->', lt + 4);
      const stop = end === -1 ? src.length : end + 3;
      tokens.push({ kind: 'comment', raw: src.slice(lt, stop) });
      i = stop;
      textStart = i;
      continue;
    }

    // CDATA
    if (src.startsWith('<![CDATA[', lt)) {
      flushText(lt);
      const end = src.indexOf(']]>', lt + 9);
      const stop = end === -1 ? src.length : end + 3;
      tokens.push({ kind: 'cdata', raw: src.slice(lt, stop) });
      i = stop;
      textStart = i;
      continue;
    }

    // Doctype / other declarations
    if (src.startsWith('<!', lt)) {
      flushText(lt);
      const end = src.indexOf('>', lt + 2);
      const stop = end === -1 ? src.length : end + 1;
      tokens.push({ kind: 'doctype', raw: src.slice(lt, stop) });
      i = stop;
      textStart = i;
      continue;
    }

    // Processing instruction
    if (src.startsWith('<?', lt)) {
      flushText(lt);
      const end = src.indexOf('>', lt + 2);
      const stop = end === -1 ? src.length : end + 1;
      tokens.push({ kind: 'doctype', raw: src.slice(lt, stop) });
      i = stop;
      textStart = i;
      continue;
    }

    // Closing tag
    if (src.startsWith('</', lt)) {
      flushText(lt);
      TAG_NAME_RE.lastIndex = lt + 2;
      const m = TAG_NAME_RE.exec(src);
      if (!m) {
        // Bare `</` — treat as text to avoid dropping content.
        i = lt + 2;
        continue;
      }
      const name = m[0].toLowerCase();
      const end = src.indexOf('>', TAG_NAME_RE.lastIndex);
      const stop = end === -1 ? src.length : end + 1;
      tokens.push({
        kind: 'tag',
        name,
        attributes: [],
        selfClosing: false,
        closing: true,
        closeAhead: false,
        raw: src.slice(lt, stop),
      });
      i = stop;
      textStart = i;
      continue;
    }

    // Opening tag
    TAG_NAME_RE.lastIndex = lt + 1;
    const nameMatch = TAG_NAME_RE.exec(src);
    if (!nameMatch) {
      // A lone `<` — keep as text.
      i = lt + 1;
      continue;
    }

    const name = nameMatch[0].toLowerCase();
    flushText(lt);
    let p = TAG_NAME_RE.lastIndex;
    const attributes: Attribute[] = [];
    let selfClosing = false;

    // Parse attributes until `>` (respecting quotes).
    while (p < src.length) {
      // skip whitespace
      while (p < src.length && /\s/.test(src[p] as string)) p++;
      if (p >= src.length) break;
      const ch = src[p] as string;
      if (ch === '>') {
        p++;
        break;
      }
      if (ch === '/' && src[p + 1] === '>') {
        selfClosing = true;
        p += 2;
        break;
      }
      ATTR_NAME_RE.lastIndex = p;
      const an = ATTR_NAME_RE.exec(src);
      if (!an) {
        p++;
        continue;
      }
      const attrName = an[0];
      const attrStart = p;
      p = ATTR_NAME_RE.lastIndex;
      while (p < src.length && /\s/.test(src[p] as string)) p++;
      let value: string | null = null;
      if (src[p] === '=') {
        p++;
        while (p < src.length && /\s/.test(src[p] as string)) p++;
        const quote = src[p];
        if (quote === '"' || quote === "'") {
          const end = src.indexOf(quote, p + 1);
          const stop = end === -1 ? src.length : end;
          value = src.slice(p + 1, stop);
          p = end === -1 ? src.length : end + 1;
        } else {
          const start = p;
          while (p < src.length && !/[\s>]/.test(src[p] as string)) p++;
          value = src.slice(start, p);
        }
      }
      attributes.push({ name: attrName, value, raw: src.slice(attrStart, p) });
    }

    tokens.push({
      kind: 'tag',
      name,
      attributes,
      selfClosing,
      closing: false,
      closeAhead: hasCloseAhead(name, p),
      raw: src.slice(lt, p),
    });
    i = p;
    textStart = i;

    // Raw-text elements: skip to their closing tag so their body is captured
    // verbatim (then dropped, because these tags are not allow-listed).
    if (name === 'script' || name === 'style' || name === 'textarea' || name === 'title' || name === 'xmp' || name === 'plaintext') {
      const closeIdx = lower.indexOf(`</${name}`, i);
      if (closeIdx === -1) {
        tokens.push({ kind: 'text', raw: src.slice(i) });
        i = src.length;
        textStart = i;
      } else {
        if (closeIdx > i) tokens.push({ kind: 'text', raw: src.slice(i, closeIdx) });
        const gt = src.indexOf('>', closeIdx);
        const stop = gt === -1 ? src.length : gt + 1;
        tokens.push({ kind: 'tag', name, attributes: [], selfClosing: false, closing: true, closeAhead: false, raw: src.slice(closeIdx, stop) });
        i = stop;
        textStart = i;
      }
    }
  }

  if (textStart < src.length) tokens.push({ kind: 'text', raw: src.slice(textStart) });
  return tokens;
}

/** Decode the handful of entities that matter for scheme obfuscation. */
function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_m, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/gi, '&')
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&sol;/gi, '/')
    .replace(/&bsol;/gi, '\\')
    .replace(/&lpar;/gi, '(')
    .replace(/&rpar;/gi, ')');
}

function safeCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return '';
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '';
  }
}

/**
 * Reduce a URL to its scheme for checking:
 * strip leading control/space chars, decode entities, remove embedded
 * whitespace + NUL (browsers ignore them inside `javascript:`), lowercase.
 */
export function urlSchemeOf(raw: string): string {
  let s = decodeEntities(raw);
  // Remove NUL, control chars, and all whitespace — they are ignored by URL
  // parsers when locating the scheme, which is exactly the bypass trick.
  s = s.replace(/[\u0000-\u0020\u007f-\u009f\u00a0\u1680\u2000-\u200f\u2028\u2029\u202f\u205f\u3000\ufeff]/g, '');
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (m) return (m[1] as string).toLowerCase();
  // Protocol-relative URLs (`//evil.com/x`) and plain relative paths are fine.
  return '';
}

/**
 * Escape an attribute value for double-quoted output.
 *
 * Already-encoded entities are preserved (only *bare* `&` becomes `&amp;`), so
 * sanitizing an already-sanitized document is idempotent — otherwise a second
 * pass would turn `&quot;` into `&amp;quot;` and corrupt the content.
 */
function escapeAttribute(value: string): string {
  return value
    .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Preserve already-escaped entities in text nodes: only escape bare `&`. */
function escapeTextPreservingEntities(text: string): string {
  return text
    .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/g, '&amp;')
    .replace(/</g, '&lt;');
}

function isAttributeAllowed(tag: string, attr: string, policy: SanitizePolicy): boolean {
  const lower = attr.toLowerCase();
  // Never allow event handlers, regardless of policy.
  if (lower.startsWith('on')) return false;
  // Never allow inline style unless explicitly listed (stripStyles governs).
  if (lower === 'style' && policy.stripStyles) return false;

  const lists = [policy.allowedAttributes['*'] ?? [], policy.allowedAttributes[tag] ?? []];
  for (const list of lists) {
    for (const pattern of list) {
      const p = pattern.toLowerCase();
      if (p.endsWith('*')) {
        if (lower.startsWith(p.slice(0, -1))) return true;
      } else if (p === lower) {
        return true;
      }
    }
  }
  return false;
}

function normalisePolicy(policy?: Partial<SanitizePolicy>): SanitizePolicy {
  const merged: SanitizePolicy = { ...DEFAULT_SANITIZE_POLICY, ...(policy ?? {}) };
  return {
    allowedTags: (merged.allowedTags ?? DEFAULT_ALLOWED_TAGS).map((t) => t.toLowerCase()),
    allowedAttributes: merged.allowedAttributes ?? DEFAULT_ALLOWED_ATTRIBUTES,
    allowedSchemes: (merged.allowedSchemes ?? DEFAULT_SANITIZE_POLICY.allowedSchemes).map((s) =>
      s.toLowerCase().replace(/:$/, ''),
    ),
    stripScripts: merged.stripScripts !== false,
    stripStyles: merged.stripStyles !== false,
    stripComments: merged.stripComments !== false,
    ...(merged.maxLength !== undefined ? { maxLength: merged.maxLength } : {}),
  };
}

export function sanitizeHtml(html: string, policy?: Partial<SanitizePolicy>): AwkResult<SanitizeResult> {
  try {
    if (typeof html !== 'string') {
      return err('INVALID_ARGUMENT', 'sanitizeHtml expects a string', { details: { type: typeof html } });
    }
    const cfg = normalisePolicy(policy);
    const allowedTags = new Set(cfg.allowedTags);
    const allowedSchemes = new Set(cfg.allowedSchemes);

    const removedTags = new Set<string>();
    const removedAttributes = new Set<string>();

    const tokens = tokenize(html);
    const out: string[] = [];
    // Stack of tags we emitted, so we can auto-close unbalanced markup and avoid
    // emitting a closing tag for something we never opened.
    const openStack: string[] = [];
    // Names currently inside a drop-content region (script/style/iframe/...).
    const dropping: string[] = [];

    for (const token of tokens) {
      if (token.kind !== 'tag') {
        // Comments / declarations / text share the TextToken shape.
        if (token.kind === 'comment') {
          if (cfg.stripComments) continue;
          out.push(token.raw);
        } else if (token.kind === 'text') {
          if (dropping.length > 0) continue;
          out.push(escapeTextPreservingEntities(token.raw));
        }
        // doctype / cdata: never useful in sanitized output — dropped.
        continue;
      }

      const tag = token.name;

      if (token.closing) {
        const idx = dropping.lastIndexOf(tag);
        if (idx !== -1) {
          dropping.length = idx;
          continue;
        }
        if (dropping.length > 0) continue;
        if (!allowedTags.has(tag)) {
          removedTags.add(tag);
          continue;
        }
        // Only close if it is actually open; otherwise drop the stray close tag.
        const stackIdx = openStack.lastIndexOf(tag);
        if (stackIdx === -1) {
          removedTags.add(tag);
          continue;
        }
        // Close any tags left open inside it first (keeps output well-formed).
        while (openStack.length > stackIdx + 1) {
          const inner = openStack.pop() as string;
          out.push(`</${inner}>`);
        }
        openStack.pop();
        out.push(`</${tag}>`);
        continue;
      }

      // Opening tag inside a drop-content region: track nesting for the same tag.
      if (dropping.length > 0) {
        if (DROP_CONTENT_TAGS.has(tag) && !VOID_TAGS.has(tag) && token.closeAhead === true) dropping.push(tag);
        continue;
      }

      if (DROP_CONTENT_TAGS.has(tag)) {
        removedTags.add(tag);
        const dropsContent =
          RAW_TEXT_TAGS.has(tag) || token.closeAhead === true || token.selfClosing || VOID_TAGS.has(tag);
        if (dropsContent && !VOID_TAGS.has(tag) && !token.selfClosing) dropping.push(tag);
        continue;
      }

      if (!allowedTags.has(tag)) {
        removedTags.add(tag);
        continue;
      }

      // Build the attribute list.
      const renderedAttrs: string[] = [];
      for (const attr of token.attributes) {
        const attrName = attr.name.toLowerCase();
        if (!isAttributeAllowed(tag, attrName, cfg)) {
          removedAttributes.add(attrName);
          continue;
        }
        const value = attr.value ?? '';
        if (URL_ATTRIBUTES.has(attrName)) {
          // `srcset` holds a comma-separated list of "url descriptor" pairs, so a
          // whole-value scheme check only inspects the first candidate and a
          // `javascript:` URL in a later one survives. Validate every candidate.
          //
          // Each candidate's URL is taken whole (a space inside is descriptor
          // padding, never a separator): splitting on whitespace would cut
          // `java<TAB>script:` down to `java`, which hides the scheme entirely and
          // lets the tab-smuggled payload through.
          const candidates = attrName === 'srcset' ? value.split(',') : [value];
          let unsafe = false;
          for (const candidate of candidates) {
            const url = candidate.trim();
            const scheme = urlSchemeOf(url);
            if (scheme !== '' && (!allowedSchemes.has(scheme) || BLOCKED_SCHEMES.has(scheme))) {
              unsafe = true;
              break;
            }
            if (scheme === '' && /^[a-z][a-z0-9+.-]*$/i.test(url.trim()) && url.includes(':')) {
              unsafe = true;
              break;
            }
          }
          if (unsafe) {
            removedAttributes.add(attrName);
            continue;
          }
        }
        renderedAttrs.push(`${attrName}="${escapeAttribute(value)}"`);
      }

      if (tag === 'a') {
        // Force safe link semantics on every anchor.
        const has = (n: string): boolean => renderedAttrs.some((a) => a.startsWith(`${n}=`));
        if (has('target') && !has('rel')) renderedAttrs.push('rel="noopener noreferrer"');
      }

      const attrStr = renderedAttrs.length > 0 ? ` ${renderedAttrs.join(' ')}` : '';
      if (VOID_TAGS.has(tag) || token.selfClosing) {
        out.push(`<${tag}${attrStr}${VOID_TAGS.has(tag) ? ' /' : ''}>`);
      } else {
        out.push(`<${tag}${attrStr}>`);
        openStack.push(tag);
      }
    }

    // Close anything still open.
    while (openStack.length > 0) {
      const tag = openStack.pop() as string;
      out.push(`</${tag}>`);
    }

    let result = out.join('');

    if (cfg.maxLength !== undefined && cfg.maxLength > 0 && result.length > cfg.maxLength) {
      result = result.slice(0, cfg.maxLength);
      // Avoid leaving a dangling tag fragment at the cut point.
      const lastLt = result.lastIndexOf('<');
      const lastGt = result.lastIndexOf('>');
      if (lastLt > lastGt) result = result.slice(0, lastLt);
    }

    return ok({
      html: result,
      removedTags: [...removedTags],
      removedAttributes: [...removedAttributes],
      modified: result !== html || removedTags.size > 0 || removedAttributes.size > 0,
    });
  } catch (e) {
    return err('SANITIZATION_FAILED', `HTML sanitization failed: ${e instanceof Error ? e.message : String(e)}`, {
      cause: e,
    });
  }
}
