/**
 * Agents' WebKit — browser half: the bundle's own configuration page.
 *
 * Registers one keyed cell in `plugins.bundle.config` (key = this bundle's
 * package name). The Plugin Manager renders that cell on the bundle's page,
 * between its description and its rows, in two shapes:
 *
 *   view: 'summary' — the one-liner only;
 *   view: 'page'    — the full form with its save control.
 *
 * SAVE CHANNEL
 * ------------
 * The page does NOT keep its own copy of the configuration. It writes through
 * the host's own configuration form, handed in as the `form` owner prop:
 *
 *   form.state  — the Host-owned snapshot
 *                 { status, value, base, user, revision, writable }
 *   form.mutate — (ops, expectedRevision) => Promise<boolean>
 *
 * The Plugin Manager owns that form (it is the settings document for this
 * bundle's *config row*), so `mutate` is a real Host write that persists the
 * profile patch and applies it through the Loader. The Host half that runs the
 * agent tools reads the saved value through the `awkSettings` service, so a
 * save reaches the tools without staging anything in localStorage.
 *
 * A hand-written module bundle: no build step, no dependency beyond the `react`
 * the shell already provides. Every colour comes from a `--dsw-alias-*` theme
 * token, so the page survives a light/dark switch.
 */
window.__ModuleLoader__.load({
  id: '@local/awk-webkit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef, useCallback } = React;

    /**
     * Dotted paths of the schema fields declared `role('secret')`, mirroring
     * `host/index.js`. `model.apiKey` is a fixed path; the backend keys are
     * per-row, so `secretAt` also consults the row value directly.
     */
    const SECRET_PATHS = ['model.apiKey', 'proxy.password'];

    /** Dictionary namespace owned by this plugin. */
    const NS = 'awkWebkit';
    /** This bundle's package name: the `plugins.bundle.config` cell key. */
    const BUNDLE = '@local/awk-webkit';
    /**
     * The host-level configuration row this bundle's patch inserts. The Settings
     * page and the Plugin Manager page both address configuration by Loader
     * *row*, so the form cell is registered against this id.
     */
    const CONFIG_ROW_ID = 'awk-webkit-config';
    /** `plugins.row.config` key: `<bundle package>#<row id>`. */
    const ROW_CONFIG_KEY = BUNDLE + '#' + CONFIG_ROW_ID;

    // ── copy ────────────────────────────────────────────────────────────────
    const zh = {
      rowHint: '配置在下方插件行 “AWK WebKit 配置” 中：点该行右侧的配置按钮编辑；保存后搜索后端、抓取策略、脚本开关与模型配置立即生效。',
      'meta.title': 'Agents\' WebKit',
      'meta.description': '为 Agent 提供 Web_Search / Web_Fetch / Web_Script 三大工具，并在这里配置搜索后端、抓取行为、安全策略、反爬、脚本与模型。',
      summary: '搜索 / 抓取 / 安全 / 反爬 / 脚本 / 模型 · 六组选项',

      'section.search': '搜索',
      'section.search.hint': '多后端聚合搜索：启用哪些后端、每个后端的凭据与超时。没有 API key 的后端会被自动跳过。',
      'section.fetch': '抓取',
      'section.fetch.hint': '网页抓取与内容精炼：输出格式、体积上限、超时与渲染策略。',
      'section.security': '安全',
      'section.security.hint': 'SSRF 防护与提示词注入检测。默认拒绝内网、回环与云元数据地址。',
      'section.proxy': '代理出口',
      'section.proxy.hint': '让抓取、搜索后端与浏览器统一从本地代理出去。flclash 复用已运行的客户端；clash 由插件在启动时拉起自己的内核（切换到此模式需重启插件生效）。',
      'field.interfaceName': '网卡名称',
      'field.prefix': 'IPv6 前缀（留空自动探测）',
      'field.rotateEveryMs': '轮换周期（毫秒）',
      'field.allowedPort': '首选端口',
      'field.profileId': 'TLS 画像（留空随机）',
      'field.endpoint': '节点地址',
      'field.proxyMode': '出口模式',
      'field.proxyEndpoint': '代理地址',
      'field.proxyUsername': '代理用户名',
      'field.proxyPassword': '代理密码',
      'field.clashConfigPath': 'Clash 配置文件',
      'field.clashBinaryPath': 'Clash 内核路径',
      'field.clashPort': 'Clash 混合端口',
      'action.addNode': '添加节点',
      'action.remove': '移除',
      'field.maxConcurrency': '最大并发',
      'section.script': '脚本',
      'section.script.hint': '浏览器自动化：无头模式、行为模拟与单次操作超时。',
      'section.model': '模型',
      'section.model.hint': '浏览器内 workflow 引擎直接与模型对话时使用的 OpenAI 兼容端点。',

      enabled: '启用',
      'field.defaultMaxResults': '默认结果数',
      'field.maxHtmlBytes': 'HTML 体积上限（字节）',
      'field.timeoutMs': '超时（毫秒）',
      'field.renderStrategy': '渲染策略',
      'field.formats': '输出格式',
      'field.allowPrivateIps': '允许私有网段',
      'field.allowLoopback': '允许回环地址',
      'field.maxRedirects': '最大重定向次数',
      'field.blockSeverity': '注入拦截阈值',
      'field.poolSize': '身份池大小',
      'field.maxRequestsPerWindow': '单窗口请求上限',
      'field.headless': '无头模式',
      'field.humanize': '行为模拟',
      'field.baseUrl': 'Base URL',
      'field.apiKey': 'API Key',
      'field.model': '模型',

      backends: '后端',
      'backends.hint': '每个后端一行；留空 apiKey 视为未配置，该后端自动跳过。',
      'backends.add': '添加后端',
      'backends.remove': '删除',
      'backends.empty': '还没有后端。至少添加一个才能搜索。',
      'backend.type': '类型',
      'backend.priority': '优先级',
      'backend.priorityHint': '数值越小越优先。',
      'backend.baseUrl': 'Base URL',
      'backend.site': '子站',
      'backend.sort': '排序参数',
      'backend.maxResults': '单后端上限',
      'backend.timeoutMs': '超时（毫秒）',
      'backend.apiKeyPlaceholder': '未设置',
      'backend.apiKeyKept': '留空则保持当前密钥不变',

      save: '保存',
      saving: '保存中…',
      discard: '放弃更改',
      unsaved: '有未保存的更改',
      saved: '已保存',
      'save.failed': '保存失败',
      'save.unavailable': '当前部署不允许写入配置。',
      'load.unavailable': 'Host 尚未提供本插件的配置项；请确认 Host 半已启用。',
      'load.loading': '正在读取配置…',
      'secret.set': '已设置',
      'secret.unset': '未设置',
      show: '显示',
      hide: '隐藏',
      'readonly.notice': '当前为只读：Host 未开放配置写入。',
      'dirty.leave': '有未保存的更改，确定离开？',

      'opt.render.auto': '自动',
      'opt.render.static': '静态',
      'opt.render.spa': 'SPA',
      'opt.render.none': '不渲染',
      'opt.sev.low': '低',
      'opt.sev.medium': '中',
      'opt.sev.high': '高',
      'opt.sev.critical': '紧急',
      'opt.proxy.direct': '直连',
      'opt.proxy.flclash': '复用 FlClash / mihomo',
      'opt.proxy.clash': '由插件拉起 Clash 内核',
    };

    const en = {
      rowHint: 'Configured on the “AWK WebKit Config” row below: press that row’s configure button. Search backends, fetch policy, scripting and model settings apply immediately.',
      'meta.title': 'Agents\' WebKit',
      'meta.description': 'Web_Search / Web_Fetch / Web_Script for agents, with search backends, fetch behaviour, security policy, anti-crawl, scripting and model settings configured here.',
      summary: 'Search / Fetch / Security / Anti-Crawl / Script / Model',

      'section.search': 'Search',
      'section.search.hint': 'Multi-backend search: which backends run, their credentials and timeouts. A backend without an API key is skipped.',
      'section.fetch': 'Fetch',
      'section.fetch.hint': 'Page fetching and content refinement: output formats, size cap, timeout and render strategy.',
      'section.security': 'Security',
      'section.security.hint': 'SSRF guard and prompt-injection detection. Private, loopback and cloud-metadata addresses are refused by default.',
      'section.proxy': 'Proxy egress',
      'section.proxy.hint': 'Route fetches, search backends and browser sessions through a local proxy. flclash reuses a running client; clash launches the plugin’s own core at plugin start (restart required after switching to it).',
      'field.interfaceName': 'Interface name',
      'field.prefix': 'IPv6 prefix (empty = auto-detect)',
      'field.rotateEveryMs': 'Rotation period (ms)',
      'field.allowedPort': 'Preferred port',
      'field.profileId': 'TLS profile (empty = random)',
      'field.endpoint': 'Node endpoint',
      'field.proxyMode': 'Mode',
      'field.proxyEndpoint': 'Proxy endpoint',
      'field.proxyUsername': 'Proxy username',
      'field.proxyPassword': 'Proxy password',
      'field.clashConfigPath': 'Clash config file',
      'field.clashBinaryPath': 'Clash core binary',
      'field.clashPort': 'Clash mixed port',
      'action.addNode': 'Add node',
      'action.remove': 'Remove',
      'field.maxConcurrency': 'Max concurrency',
      'section.script': 'Script',
      'section.script.hint': 'Browser automation: headless mode, behaviour simulation and per-action timeout.',
      'section.model': 'Model',
      'section.model.hint': 'The OpenAI-compatible endpoint the in-browser workflow engine talks to.',

      enabled: 'Enabled',
      'field.defaultMaxResults': 'Default results',
      'field.maxHtmlBytes': 'Max HTML bytes',
      'field.timeoutMs': 'Timeout (ms)',
      'field.renderStrategy': 'Render strategy',
      'field.formats': 'Output formats',
      'field.allowPrivateIps': 'Allow private ranges',
      'field.allowLoopback': 'Allow loopback',
      'field.maxRedirects': 'Max redirects',
      'field.blockSeverity': 'Injection block threshold',
      'field.poolSize': 'Identity pool size',
      'field.maxRequestsPerWindow': 'Requests per window',
      'field.headless': 'Headless',
      'field.humanize': 'Behaviour simulation',
      'field.baseUrl': 'Base URL',
      'field.apiKey': 'API key',
      'field.model': 'Model',

      backends: 'Backends',
      'backends.hint': 'One row per backend. An empty API key means "not configured", and that backend is skipped.',
      'backends.add': 'Add backend',
      'backends.remove': 'Remove',
      'backends.empty': 'No backends yet. Add at least one to search.',
      'backend.type': 'Type',
      'backend.priority': 'Priority',
      'backend.priorityHint': 'Lower runs first.',
      'backend.baseUrl': 'Base URL',
      'backend.site': 'Site',
      'backend.sort': 'Sort parameter',
      'backend.maxResults': 'Per-backend cap',
      'backend.timeoutMs': 'Timeout (ms)',
      'backend.apiKeyPlaceholder': 'Not set',
      'backend.apiKeyKept': 'Leave blank to keep the current key',

      save: 'Save',
      saving: 'Saving…',
      discard: 'Discard',
      unsaved: 'Unsaved changes',
      saved: 'Saved',
      'save.failed': 'Save failed',
      'save.unavailable': 'This deployment does not allow configuration writes.',
      'load.unavailable': 'The host serves no configuration for this plugin yet. Check that its Host half is enabled.',
      'load.loading': 'Reading configuration…',
      'secret.set': 'Set',
      'secret.unset': 'Not set',
      show: 'Show',
      hide: 'Hide',
      'readonly.notice': 'Read-only: the host does not allow configuration writes.',
      'dirty.leave': 'You have unsaved changes. Leave anyway?',

      'opt.render.auto': 'Auto',
      'opt.render.static': 'Static',
      'opt.render.spa': 'SPA',
      'opt.render.none': 'None',
      'opt.sev.low': 'Low',
      'opt.sev.medium': 'Medium',
      'opt.sev.high': 'High',
      'opt.sev.critical': 'Critical',
      'opt.proxy.direct': 'Direct',
      'opt.proxy.flclash': 'Reuse FlClash / mihomo',
      'opt.proxy.clash': 'Launch Clash core',
    };

    // ── the configuration shape ─────────────────────────────────────────────
    // Mirrors `BACKEND_TYPES` in host/config.js exactly. Keeping only four here
    // made every free-* row stored by the operator file render as `tavily`
    // (normaliseBackend falls back for unknown types), so opening the Settings
    // page and saving silently rewrote a working key-less backend.
    const BACKEND_TYPES = [
      'tavily', 'searxng', 'serper',
      'free-bing', 'free-ddg', 'free-wikipedia',
      'free-mwmbl', 'free-searchmysite', 'free-baidu',
      'free-startpage', 'free-bing-news', 'free-google-news',
      'platform-github', 'platform-hackernews', 'platform-stackexchange',
      'platform-huggingface', 'platform-npm', 'platform-openalex', 'platform-devto',
      'platform-crossref', 'platform-arxiv',
    ];
    // Mirrors DEFAULT_BACKENDS in host/config.js: key-less sources are on out of
    // the box; paid and niche rows stay off until the operator opts in.
    const DEFAULT_BACKENDS = [
      { id: 'free-ddg', type: 'free-ddg', enabled: true, priority: 100, timeoutMs: 20000 },
      { id: 'free-startpage', type: 'free-startpage', enabled: true, priority: 90, timeoutMs: 8000 },
      { id: 'free-bing', type: 'free-bing', enabled: false, priority: 95, timeoutMs: 20000 },
      { id: 'free-baidu', type: 'free-baidu', enabled: false, priority: 85, timeoutMs: 15000 },
      { id: 'free-mwmbl', type: 'free-mwmbl', enabled: false, priority: 70, timeoutMs: 20000 },
      { id: 'free-wikipedia', type: 'free-wikipedia', enabled: true, priority: 60, timeoutMs: 20000 },
      { id: 'free-bing-news', type: 'free-bing-news', enabled: false, priority: 40, timeoutMs: 10000 },
      { id: 'free-google-news', type: 'free-google-news', enabled: false, priority: 35, timeoutMs: 10000 },
      { id: 'free-searchmysite', type: 'free-searchmysite', enabled: false, priority: 25, timeoutMs: 20000 },
      { id: 'tavily', type: 'tavily', enabled: false, priority: 100, timeoutMs: 20000 },
      { id: 'searxng', type: 'searxng', enabled: false, priority: 80, baseUrl: 'http://localhost:8080', timeoutMs: 20000 },
      { id: 'serper', type: 'serper', enabled: false, priority: 60, timeoutMs: 20000 },
    ];
    const FORMATS = ['markdown', 'text', 'json', 'html'];
    const RENDER_STRATEGIES = ['auto', 'static', 'spa', 'none'];
    const PROXY_MODES = ['direct', 'flclash', 'clash'];
    // Mirrors `BLOCK_SEVERITIES` in host/config.js.
    const SEVERITIES = ['low', 'medium', 'high', 'critical'];

    /** Defaults for every field, matching the Host half's own defaults. */
    function defaults() {
      return {
        search: {
          enabled: true,
          defaultMaxResults: 10,
          backends: DEFAULT_BACKENDS.map(normaliseBackend),
        },
        fetch: {
          enabled: true,
          formats: ['markdown'],
          maxHtmlBytes: 10 * 1024 * 1024,
          timeoutMs: 30000,
          renderStrategy: 'auto',
        },
        security: {
          ssrf: { allowPrivateIps: false, allowLoopback: false, maxRedirects: 5 },
          injection: { blockSeverity: 'high' },
        },
        proxy: {
          enabled: false,
          mode: 'direct',
          endpoint: 'http://127.0.0.1:7890',
          username: '',
          password: '',
          clashConfigPath: '',
          clashBinaryPath: '',
          clashPort: 7891,
        },
        script: { enabled: false, headless: true, humanize: false, timeoutMs: 30000 },
        model: { baseUrl: '', model: '' },
      };
    }

    const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

    /** Fill `target` from `source`, keeping only fields the shape already knows. */
    function mergeInto(base, source) {
      if (!isObject(source)) return base;
      const out = { ...base };
      for (const key of Object.keys(base)) {
        if (!(key in source)) continue;
        const current = base[key];
        const incoming = source[key];
        if (isObject(current)) out[key] = mergeInto(current, incoming);
        else if (Array.isArray(current)) out[key] = Array.isArray(incoming) ? incoming.slice() : current;
        else if (incoming === undefined || incoming === null) out[key] = current;
        else out[key] = incoming;
      }
      return out;
    }

    /** A backend row normalised for rendering, whatever the Host stored. */
    function normaliseBackend(raw, index) {
      const source = isObject(raw) ? raw : {};
      const type = BACKEND_TYPES.includes(source.type) ? source.type : 'tavily';
      const id = typeof source.id === 'string' && source.id !== '' ? source.id : `${type}-${index + 1}`;
      return {
        // Keep unknown-extra keys the operator stored (e.g. options/maxRetries)
        // instead of silently dropping them on the next Save.
        ...source,
        id,
        type,
        enabled: source.enabled !== false,
        priority: toNumber(source.priority, 50),
        // `describe` strips a secret field from the value instead of masking it,
        // so "absent" must stay absent here. Filling it with '' would make the
        // draft differ from the accepted value forever, and the resulting write
        // would then be refused by the Host's round-trip check.
        apiKey: typeof source.apiKey === 'string' ? source.apiKey : undefined,
        baseUrl: typeof source.baseUrl === 'string' ? source.baseUrl : '',
        site: typeof source.site === 'string' ? source.site : '',
        sort: typeof source.sort === 'string' ? source.sort : '',
        maxResults: toNumber(source.maxResults, 0),
        timeoutMs: toNumber(source.timeoutMs, 20000),
      };
    }

    function toNumber(value, fallback) {
      const n = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(n) ? n : fallback;
    }

    /**
     * Deep-merge a Host snapshot onto the defaults.
     * `backends` is normalised element-wise rather than replaced wholesale, so a
     * stored row with an unknown type still renders as an editable row.
     */
    function fromHost(value) {
      const base = defaults();
      const merged = mergeInto(base, value);
      // An empty array is a real value ("no backends configured"), not a missing
      // one: falling back to the presets would make the page rewrite rows the
      // user removed, and the resulting index ops would address nothing.
      const rows = isObject(value) && isObject(value.search) && Array.isArray(value.search.backends)
        ? value.search.backends
        : (isObject(value) && isObject(value.search) ? [] : base.search.backends);
      merged.search.backends = rows.map(normaliseBackend);
      if (!Array.isArray(merged.fetch.formats) || merged.fetch.formats.length === 0) {
        merged.fetch.formats = base.fetch.formats.slice();
      }
      // Drop formats the Host does not accept, so a stale value cannot be sent.
      merged.fetch.formats = merged.fetch.formats.filter((f) => FORMATS.includes(f));
      if (!RENDER_STRATEGIES.includes(merged.fetch.renderStrategy)) merged.fetch.renderStrategy = 'auto';
      if (!SEVERITIES.includes(merged.security.injection.blockSeverity)) merged.security.injection.blockSeverity = 'high';
      if (!PROXY_MODES.includes(merged.proxy.mode)) merged.proxy.mode = 'direct';
      return merged;
    }

    /** Read a value at `path`, or undefined when the path does not resolve. */
    function readPath(value, path) {
      let node = value;
      for (const key of path) {
        if (node === null || node === undefined) return undefined;
        node = node[key];
      }
      return node;
    }

    /** Stable JSON with sorted keys, for dirty comparison. */
    function stable(value) {
      if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
      if (isObject(value)) {
        // A key holding `undefined` is indistinguishable from an absent key once
        // the value is JSON-serialized, so omit it here too: otherwise a secret
        // the Host stripped would keep the form permanently dirty.
        const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
      }
      return JSON.stringify(value === undefined ? null : value);
    }

    // ── writing the draft back as settings ops ──────────────────────────────
    /** A backend row's write path, relative to the settings section root. */
    const backendPath = (index, field) => ['search', 'backends', index, ...(field === undefined ? [] : [field])];

    /** One op that removes an array element. */
    const unsetPath = (path) => ({ op: 'unset', path });
    /** One op that sets a value. */
    const setPath = (path, value) => ({ op: 'set', path, value });

    /**
     * Diff `next` against `previous` and produce the ordered ops that turn one
     * into the other.
     *
     * Array handling is index-addressed, as the settings transport requires:
     * an element beyond `previous` is appended with `set`, a removed tail is
     * trimmed with `unset` from the highest index down, and a changed element is
     * written whole. Writing a whole object element (rather than descending
     * into it) also keeps a backend row's `id` intact.
     */
    function diffOps(previous, next, path = [], out = []) {
      if (Array.isArray(next)) {
        const before = Array.isArray(previous) ? previous : [];
        const shared = Math.min(before.length, next.length);
        for (let i = 0; i < shared; i++) {
          if (stable(before[i]) === stable(next[i])) continue;
          // Descend into an object element instead of replacing it wholesale:
          // the Host strips `role('secret')` fields from the value it shows, so a
          // whole-element write would carry `undefined` for the stored key and
          // silently erase it. Field-level ops only touch what actually changed.
          if (isObject(before[i]) && isObject(next[i])) {
            diffOps(before[i], next[i], [...path, i], out);
          } else {
            out.push(setPath([...path, i], next[i]));
          }
        }
        for (let i = before.length; i < next.length; i++) out.push(setPath([...path, i], next[i]));
        // Trim from the end so each removal leaves the next index valid.
        for (let i = before.length - 1; i >= next.length; i--) out.push(unsetPath([...path, i]));
        return out;
      }

      if (isObject(next)) {
        const before = isObject(previous) ? previous : {};
        for (const key of Object.keys(next)) {
          const value = next[key];
          // An undefined key means "leave whatever is stored": it is how the page
          // represents a secret the Host stripped from the value.
          if (value === undefined) continue;
          if (stable(before[key]) === stable(value)) continue;
          // An empty array where a value used to be is still an array write.
          if (isObject(value) || Array.isArray(value)) diffOps(before[key], value, [...path, key], out);
          else out.push(setPath([...path, key], value));
        }
        for (const key of Object.keys(before)) {
          if (before[key] === undefined) continue;
          if (!(key in next) || next[key] === undefined) out.push(unsetPath([...path, key]));
        }
        return out;
      }

      out.push(setPath(path, next));
      return out;
    }

    /**
     * Keep a secret the user never touched.
     *
     * `describe` reads with `redactSecrets: true`, so a secret field is *absent*
     * from the value this page renders — an untouched key therefore reads as an
     * empty string, and writing it back would clear the stored key.
     *
     * A backend row is written whole (index paths address array elements), so a
     * row-level `set` must be filtered *inside* the object: any key field that is
     * empty in the draft is dropped from the payload. An all-secret row then
     * carries only its non-secret changes.
     *
     * @param ops - the diff produced from the accepted value to the draft.
     * @param draft - the draft the user edited.
     * @param secretPaths - `dotted.path -> isSet`, from `state.secrets`.
     * @returns the ops that may be written without clearing a stored secret.
     */
    function protectSecrets(ops, draft, secretPaths) {
      if (secretPaths.size === 0) return ops;
      const out = [];
      for (const op of ops) {
        if (op.op !== 'set' || typeof op.value !== 'object' || op.value === null || Array.isArray(op.value)) {
          // A scalar at a declared secret path is dropped when left empty.
          if (op.op === 'set' && secretPaths.has(op.path.map(String).join('.'))) {
            const value = readPath(draft, op.path);
            if (value === '' || value === undefined) continue;
          }
          out.push(op);
          continue;
        }
        // An object element: strip each empty secret field inside it.
        const prefix = op.path.map(String).join('.');
        const pruned = { ...op.value };
        let changed = false;
        for (const [key, dotted] of secretPaths) {
          if (dotted !== true) continue;
          if (!key.startsWith(`${prefix}.`)) continue;
          const field = key.slice(prefix.length + 1);
          const value = readPath(op.value, field.split('.'));
          if (value === '' || value === undefined) {
            deleteNested(pruned, field.split('.'));
            changed = true;
          }
        }
        if (changed) out.push({ ...op, value: pruned });
        else out.push(op);
      }
      return out;
    }

    /** Remove `path` from an object, leaving array/object parents intact. */
    function deleteNested(target, path) {
      let node = target;
      for (let i = 0; i < path.length - 1; i++) {
        const key = path[i];
        if (node === null || typeof node !== 'object') return;
        node = node[key];
      }
      if (node !== null && typeof node === 'object') delete node[path[path.length - 1]];
    }

    // ── theme-token styling ─────────────────────────────────────────────────
    // Only `--dsw-alias-*` tokens and token-derived values: a renamed token
    // degrades the look, never the layout or the contrast contract.
    const CSS = `
.awk-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 760px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.awk-root *, .awk-root *::before, .awk-root *::after { box-sizing: border-box; }
.awk-head { display: flex; flex-direction: column; gap: 2px; }
.awk-head h3 { margin: 0; font-size: 15px; font-weight: 600; line-height: 22px; }
.awk-head p { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.awk-hint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }

.awk-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.awk-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.awk-card-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 20px; }
.awk-card-hint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }

.awk-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  align-items: center;
  gap: 12px;
  min-height: 30px;
}
.awk-row-top { align-items: start; }
.awk-label { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.awk-label-text { color: var(--dsw-alias-label-primary); font-size: 13px; }
.awk-label-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.awk-control { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
.awk-control-fill { justify-content: stretch; }
.awk-control-fill > * { flex: 1 1 auto; min-width: 0; }

.awk-input, .awk-select {
  font: inherit;
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  padding: 4px 8px;
  height: 28px;
  min-width: 0;
}
.awk-input:hover, .awk-select:hover { border-color: var(--dsw-alias-border-l3); }
.awk-input:focus-visible, .awk-select:focus-visible, .awk-btn:focus-visible, .awk-switch:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.awk-input:disabled, .awk-select:disabled { color: var(--dsw-alias-label-dimmed); cursor: not-allowed; }
.awk-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.awk-input-num { text-align: right; font-variant-numeric: tabular-nums; }

.awk-switch {
  position: relative;
  flex: 0 0 auto;
  width: 34px;
  height: 20px;
  padding: 0;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-3);
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}
.awk-switch[aria-checked='true'] {
  background: var(--dsw-alias-state-business-primary);
  border-color: var(--dsw-alias-state-business-primary);
}
.awk-switch:disabled { cursor: not-allowed; opacity: 0.6; }
.awk-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1));
  transition: transform 120ms ease;
}
.awk-switch[aria-checked='true'] .awk-switch-thumb { transform: translateX(14px); }

.awk-btn {
  font: inherit;
  font-size: 12px;
  height: 28px;
  padding: 0 12px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.awk-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.awk-btn:disabled { cursor: not-allowed; color: var(--dsw-alias-label-dimmed); }
.awk-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-inverted);
  font-weight: 600;
}
.awk-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.awk-btn-ghost { background: transparent; border-color: transparent; color: var(--dsw-alias-label-secondary); }
.awk-btn-ghost:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.awk-btn-sm { height: 24px; padding: 0 8px; font-size: 11px; }
.awk-btn-danger { color: var(--dsw-alias-state-error-primary); }

.awk-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 2px;
}
.awk-foot-note { flex: 1 1 auto; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.awk-foot-note[data-tone='warn'] { color: var(--dsw-alias-state-warn-label); }
.awk-foot-note[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
.awk-foot-note[data-tone='success'] { color: var(--dsw-alias-state-success-primary); }
.awk-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  vertical-align: 1px;
  background: var(--dsw-alias-state-warn-primary);
}

.awk-notice {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 18px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.awk-notice[data-tone='warn'] { background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); }
.awk-notice[data-tone='error'] { background: var(--dsw-alias-state-error-secondary); color: var(--dsw-alias-state-error-primary); }

.awk-backends { display: flex; flex-direction: column; gap: 8px; }
.awk-backend {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
}
.awk-backend-head { display: flex; align-items: center; gap: 8px; }
.awk-backend-head > .awk-select { flex: 0 0 120px; }
.awk-backend-grow { flex: 1 1 auto; }
.awk-backend-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 12px;
}
.awk-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.awk-field-label { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.awk-secret { display: flex; align-items: center; gap: 6px; min-width: 0; }
.awk-secret > .awk-input { flex: 1 1 auto; }

.awk-chips { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
.awk-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  cursor: pointer;
}
.awk-chip[aria-pressed='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.awk-chip:disabled { cursor: not-allowed; opacity: 0.6; }
.awk-chip:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

@media (max-width: 560px) {
  .awk-row { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .awk-control { justify-content: flex-start; }
  .awk-backend-grid { grid-template-columns: minmax(0, 1fr); }
  .awk-chips { justify-content: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .awk-switch, .awk-switch-thumb { transition: none; }
}
`;

    // ── controls ────────────────────────────────────────────────────────────
    /** A label/value row: text on the left, one control on the right. */
    function Row({ label, hint, children, fill }) {
      return h(
        'div',
        { className: `awk-row${hint ? ' awk-row-top' : ''}` },
        h('div', { className: 'awk-label' },
          h('span', { className: 'awk-label-text' }, label),
          hint ? h('span', { className: 'awk-label-hint' }, hint) : null),
        h('div', { className: `awk-control${fill ? ' awk-control-fill' : ''}` }, children),
      );
    }

    /** A switch with `role="switch"` and `aria-checked`, matching host controls. */
    function Switch({ checked, onChange, disabled, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        className: 'awk-switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: disabled === true,
        onClick: () => onChange(!checked),
      }, h('span', { className: 'awk-switch-thumb', 'aria-hidden': true }));
    }

    function NumberInput({ value, onChange, disabled, min, step, label }) {
      // The draft keeps whatever the user typed until it parses, so a partially
      // typed number does not snap back mid-edit.
      const [draft, setDraft] = useState(String(value));
      const focused = useRef(false);
      useEffect(() => {
        if (!focused.current) setDraft(String(value));
      }, [value]);
      const commit = (raw) => {
        const n = Number(raw);
        if (raw.trim() === '' || !Number.isFinite(n)) return;
        onChange(min !== undefined ? Math.max(min, Math.trunc(n)) : Math.trunc(n));
      };
      return h('input', {
        type: 'number',
        className: 'awk-input awk-input-num',
        'aria-label': label,
        value: draft,
        min,
        step: step === undefined ? 1 : step,
        disabled: disabled === true,
        onFocus: () => { focused.current = true; },
        onBlur: () => {
          focused.current = false;
          commit(draft);
          setDraft(String(value));
        },
        onChange: (event) => {
          setDraft(event.target.value);
          commit(event.target.value);
        },
      });
    }

    function TextInput({ value, onChange, disabled, placeholder, label, type }) {
      return h('input', {
        type: type === undefined ? 'text' : type,
        className: 'awk-input',
        'aria-label': label,
        value,
        placeholder,
        spellCheck: false,
        autoComplete: 'off',
        disabled: disabled === true,
        onChange: (event) => onChange(event.target.value),
      });
    }

    function Select({ value, onChange, options, disabled, label }) {
      return h('select', {
        className: 'awk-select',
        'aria-label': label,
        value,
        disabled: disabled === true,
        onChange: (event) => onChange(event.target.value),
      }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label)));
    }

    /** A plain push button, themed from the same tokens as the rest of the form. */
    function Button({ label, onClick, disabled, tone }) {
      return h('button', {
        type: 'button',
        className: 'awk-btn' + (tone ? ' awk-btn-' + tone : ''),
        disabled: disabled === true,
        onClick,
      }, label);
    }

    /**
     * A masked field with a reveal toggle, for API keys.
     *
     * `storedSet` reports that the Host holds a value this page cannot read back.
     * With no draft text, the field then reads "Set" rather than "Not set", and
     * leaving it empty keeps the stored key instead of clearing it.
     */
    function SecretInput({ value, onChange, disabled, placeholder, label, t, storedSet }) {
      const [shown, setShown] = useState(false);
      const empty = value === '' || value === undefined;
      const shown_placeholder = storedSet === true && empty ? t('secret.set') : placeholder;
      return h('div', { className: 'awk-secret' },
        h('input', {
          type: shown ? 'text' : 'password',
          className: 'awk-input',
          'aria-label': label,
          value: value === undefined ? '' : value,
          placeholder: shown_placeholder,
          spellCheck: false,
          autoComplete: 'new-password',
          disabled: disabled === true,
          onChange: (event) => onChange(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'awk-btn awk-btn-ghost awk-btn-sm',
          'aria-pressed': shown ? 'true' : 'false',
          disabled: disabled === true,
          onClick: () => setShown((current) => !current),
        }, shown ? t('hide') : t('show')));
    }

    /** Multi-select as pressed chips: fewer controls, no modifier keys. */
    function Chips({ values, selected, onToggle, disabled }) {
      return h('div', { className: 'awk-chips', role: 'group' }, values.map((value) =>
        h('button', {
          key: value,
          type: 'button',
          className: 'awk-chip',
          'aria-pressed': selected.includes(value) ? 'true' : 'false',
          disabled: disabled === true,
          onClick: () => onToggle(value),
        }, value)));
    }

    /** A titled section card. */
    function Card({ title, hint, children, action }) {
      return h('section', { className: 'awk-card' },
        h('div', { className: 'awk-card-head' },
          h('h4', { className: 'awk-card-title' }, title),
          action === undefined ? null : action),
        hint === undefined ? null : h('p', { className: 'awk-card-hint' }, hint),
        children);
    }

    // ── backend rows ────────────────────────────────────────────────────────
    function BackendRow({ row, index, onChange, onRemove, disabled, t, secretAt }) {
      const patch = (field) => (value) => onChange(index, { ...row, [field]: value });
      return h('div', { className: 'awk-backend' },
        h('div', { className: 'awk-backend-head' },
          h(Select, {
            value: row.type,
            disabled,
            label: t('backend.type'),
            options: BACKEND_TYPES.map((type) => ({ value: type, label: type })),
            // Changing the type re-keys the row so the stored id follows it,
            // unless the id was customised.
            onChange: (type) => onChange(index, {
              ...row,
              type,
              id: row.id === row.type || row.id === '' ? type : row.id,
            }),
          }),
          h('span', { className: 'awk-backend-grow' }),
          h('span', { className: 'awk-label-hint' }, t('enabled')),
          h(Switch, {
            checked: row.enabled,
            disabled,
            label: t('enabled'),
            onChange: patch('enabled'),
          }),
          h('button', {
            type: 'button',
            className: 'awk-btn awk-btn-ghost awk-btn-sm awk-btn-danger',
            disabled: disabled === true,
            onClick: () => onRemove(index),
            'aria-label': `${t('backends.remove')} ${row.type}`,
          }, t('backends.remove'))),
        h('div', { className: 'awk-backend-grid' },
          h('div', { className: 'awk-field' },
            h('span', { className: 'awk-field-label' }, t('backend.apiKey')),
            h(SecretInput, {
              value: row.apiKey,
              disabled,
              label: t('backend.apiKey'),
              placeholder: t('backend.apiKeyPlaceholder'),
              onChange: patch('apiKey'),
              t,
              ...(secretAt(['search', 'backends', index, 'apiKey']) ? { storedSet: true } : {}),
            })),
          h('div', { className: 'awk-field' },
            h('span', { className: 'awk-field-label' }, t('backend.baseUrl')),
            h(TextInput, {
              value: row.baseUrl,
              disabled,
              label: t('backend.baseUrl'),
              placeholder: row.type === 'searxng' ? 'http://localhost:8080' : 'https://…',
              onChange: patch('baseUrl'),
            })),
          ...(row.type === 'platform-stackexchange'
            ? [h('div', { className: 'awk-field' },
                h('span', { className: 'awk-field-label' }, t('backend.site')),
                h(TextInput, {
                  value: row.site ?? '',
                  disabled,
                  label: t('backend.site'),
                  placeholder: 'stackoverflow',
                  onChange: patch('site'),
                }))]
            : []),
          ...(row.type.startsWith('platform-')
            ? [h('div', { className: 'awk-field' },
                h('span', { className: 'awk-field-label' }, t('backend.sort')),
                h(TextInput, {
                  value: row.sort ?? '',
                  disabled,
                  label: t('backend.sort'),
                  placeholder: row.type === 'platform-stackexchange' ? 'relevance' : 'downloads',
                  onChange: patch('sort'),
                }))]
            : []),
          h('div', { className: 'awk-field' },
            h('span', { className: 'awk-field-label' }, t('backend.maxResults')),
            h(NumberInput, {
              value: row.maxResults ?? 0,
              disabled,
              min: 0,
              label: t('backend.maxResults'),
              onChange: patch('maxResults'),
            })),
          h('div', { className: 'awk-field' },
            h('span', { className: 'awk-field-label' }, t('backend.priority')),
            h(NumberInput, {
              value: row.priority,
              disabled,
              min: 1,
              label: t('backend.priority'),
              onChange: patch('priority'),
            })),
          h('div', { className: 'awk-field' },
            h('span', { className: 'awk-field-label' }, t('backend.timeoutMs')),
            h(NumberInput, {
              value: row.timeoutMs,
              disabled,
              min: 1000,
              step: 1000,
              label: t('backend.timeoutMs'),
              onChange: patch('timeoutMs'),
            }))));
    }

    // ── the page ────────────────────────────────────────────────────────────

    /**
     * The bundle's configuration page.
     *
     * Props come from the Plugin Manager: `view` (`summary` | `page`), the
     * Host-owned `form` (`state` + `mutate`), and the slot's standard hooks.
     */
    function AwkConfigPanel(props) {
      const { t, view } = props;
      // `plugins.row.config` passes the Host-owned form as a prop. This Harness
      // version has no `configForms` Client service (the slot owner supplies the
      // form instead), so when the cell is rendered without one — e.g. the
      // bundle-level cell on the detail page — the panel shows its guidance.
      const form = props.form;
      const state = form === undefined ? undefined : form.state;

      const writable = state !== undefined && state.writable === true;
      const status = state === undefined ? 'unavailable' : state.status;

      // The accepted (Host) value and the draft the user is editing.
      const accepted = useMemo(() => (state !== undefined && state.value !== undefined ? fromHost(state.value) : undefined), [state]);
      const [draft, setDraft] = useState(() => accepted ?? defaults());
      const [saving, setSaving] = useState(false);
      const [notice, setNotice] = useState(undefined);
      const revision = useRef(undefined);

      /**
       * Paths the Host declares secret, as dotted strings. `describe` reads with
       * `redactSecrets: true`, so those fields are *absent* from `state.value` —
       * not masked with a placeholder. Their presence is reported separately in
       * `state.secrets` as `{ path, set }`.
       *
       * Two consequences this page must handle:
       *   1. a secret field in the draft is empty even when one is stored, so an
       *      unchanged empty draft must NOT be written back — that would clear
       *      the stored key;
       *   2. the field's placeholder says whether a key is currently set.
       */
      // `state.secrets` is the authoritative list, but the settings controller
      // that feeds this page does not copy it out of the describe view, so it is
      // usually absent. Fall back to the observable consequence: `describe` runs
      // with `redactSecrets: true`, so a stored secret is *removed* from
      // `state.value` rather than masked. A declared secret path that is missing
      // from the value therefore means a key is stored.
      const secretPaths = useMemo(() => {
        const list = Array.isArray(state?.secrets) ? state.secrets : [];
        const map = new Map(list.map((secret) => [secret.path.map(String).join('.'), secret.set === true]));
        for (const path of SECRET_PATHS) {
          if (map.has(path)) continue;
          const stored = readPath(state?.value, path.split('.'));
          map.set(path, stored === undefined);
        }
        return map;
      }, [state]);

      /** Whether a stored secret sits at `path`. */
      const secretAt = useCallback((path) => secretPaths.get(path.map(String).join('.')) === true, [secretPaths]);

      useEffect(() => {
        if (accepted === undefined) return;
        revision.current = state === undefined ? undefined : state.revision;
        setDraft(accepted);
      }, [accepted, state]);

      const dirty = accepted !== undefined && stable(draft) !== stable(accepted);
      const disabled = !writable || saving || accepted === undefined;

      // Warn before an in-page navigation discards the draft.
      useEffect(() => {
        if (!dirty) return undefined;
        const onBeforeUnload = (event) => {
          event.preventDefault();
          // Some browsers still require a truthy returnValue.
          event.returnValue = '';
          return '';
        };
        window.addEventListener('beforeunload', onBeforeUnload);
        return () => window.removeEventListener('beforeunload', onBeforeUnload);
      }, [dirty]);

      const update = useCallback((mutate) => {
        setNotice(undefined);
        setDraft((current) => {
          const next = mutate(current);
          return next === undefined ? current : next;
        });
      }, []);

      const save = useCallback(async () => {
        if (form === undefined || accepted === undefined || !writable) return;
        const ops = protectSecrets(diffOps(accepted, draft), draft, secretPaths);
        if (ops.length === 0) {
          setNotice({ tone: 'success', text: t('saved') });
          return;
        }
        setSaving(true);
        setNotice(undefined);
        try {
          const ok = await form.mutate(ops, revision.current);
          if (ok) {
            setNotice({ tone: 'success', text: t('saved') });
          } else {
            // A refused write leaves the draft alone so nothing typed is lost.
            // Surface the ops that were attempted: the Host refuses a path that
            // its schema does not mark volatile, and that is the one failure a
            // user cannot otherwise diagnose.
            setNotice({
              tone: 'error',
              text: `${t('save.failed')} (${ops.map((op) => op.path.join('.')).join(', ')})`,
            });
          }
        } catch (error) {
          setNotice({ tone: 'error', text: `${t('save.failed')}${error && error.message ? `: ${error.message}` : ''}` });
        } finally {
          setSaving(false);
        }
      }, [form, accepted, draft, writable, t, secretPaths]);

      const discard = useCallback(() => {
        if (accepted !== undefined) setDraft(accepted);
        setNotice(undefined);
      }, [accepted]);

      // The summary shape is the one-liner the bundle card shows.
      if (view === 'summary') {
        return h('span', null, t('summary'));
      }

      // Without a form the Host serves no namespace for this bundle: say so
      // rather than showing a form whose Save cannot work.
      if (form === undefined) {
        return h('div', { className: 'awk-root' },
          h('p', { className: 'awk-notice', 'data-tone': 'warn' }, t('load.unavailable')));
      }

      if (status === 'loading' && accepted === undefined) {
        return h('div', { className: 'awk-root' },
          h('p', { className: 'awk-notice' }, t('load.loading')));
      }

      if (accepted === undefined) {
        return h('div', { className: 'awk-root' },
          h('p', { className: 'awk-notice', 'data-tone': 'warn' }, t('load.unavailable')));
      }

      const setSection = (section) => (patch) => update((current) => ({
        ...current,
        [section]: isObject(patch) ? { ...current[section], ...patch } : patch,
      }));

      const search = draft.search;
      const fetchSection = draft.fetch;
      const security = draft.security;
      const proxy = draft.proxy;
      const script = draft.script;
      const model = draft.model;

      const toggleFormat = (format) => update((current) => {
        const has = current.fetch.formats.includes(format);
        const formats = has
          ? current.fetch.formats.filter((item) => item !== format)
          : FORMATS.filter((item) => item === format || current.fetch.formats.includes(item));
        // Never leave the list empty: extraction needs at least one format.
        if (formats.length === 0) return current;
        return { ...current, fetch: { ...current.fetch, formats } };
      });

      const editBackend = (index, next) => update((current) => {
        const backends = current.search.backends.slice();
        backends[index] = next;
        return { ...current, search: { ...current.search, backends } };
      });

      const removeBackend = (index) => update((current) => ({
        ...current,
        search: { ...current.search, backends: current.search.backends.filter((_, i) => i !== index) },
      }));

      const addBackend = () => update((current) => {
        const used = new Set(current.search.backends.map((row) => row.type));
        const type = BACKEND_TYPES.find((candidate) => !used.has(candidate)) ?? BACKEND_TYPES[0];
        return {
          ...current,
          search: {
            ...current.search,
            backends: [...current.search.backends, normaliseBackend({ type, enabled: true, priority: current.search.backends.length + 1 }, current.search.backends.length)],
          },
        };
      });

      return h('div', { className: 'awk-root' },
        !writable ? h('p', { className: 'awk-notice', 'data-tone': 'warn' }, t('readonly.notice')) : null,

        // ── Search ──────────────────────────────────────────────────────────
        h(Card, { title: t('section.search'), hint: t('section.search.hint') },
          h(Row, { label: t('enabled') },
            h(Switch, {
              checked: search.enabled,
              disabled,
              label: t('section.search'),
              onChange: (enabled) => update((current) => ({ ...current, search: { ...current.search, enabled } })),
            })),
          h(Row, { label: t('field.defaultMaxResults'), fill: true },
            h(NumberInput, {
              value: search.defaultMaxResults,
              disabled,
              min: 1,
              label: t('field.defaultMaxResults'),
              onChange: (value) => update((current) => ({ ...current, search: { ...current.search, defaultMaxResults: value } })),
            })),
          h('div', { className: 'awk-row awk-row-top' },
            h('div', { className: 'awk-label' },
              h('span', { className: 'awk-label-text' }, t('backends')),
              h('span', { className: 'awk-label-hint' }, t('backends.hint'))),
            h('div', null)),
          search.backends.length === 0
            ? h('p', { className: 'awk-notice' }, t('backends.empty'))
            : h('div', { className: 'awk-backends' }, search.backends.map((row, index) =>
              h(BackendRow, {
                key: `${row.id}-${index}`,
                row,
                index,
                disabled,
                t,
                secretAt,
                onChange: editBackend,
                onRemove: removeBackend,
              }))),
          h('div', { className: 'awk-control' },
            h('button', {
              type: 'button',
              className: 'awk-btn awk-btn-sm',
              // Types may repeat after every one has been added once; the cap is
              // on total rows, not on types.
              disabled: disabled || search.backends.length >= 24,
              onClick: addBackend,
            }, t('backends.add')))),

        // ── Fetch ───────────────────────────────────────────────────────────
        h(Card, { title: t('section.fetch'), hint: t('section.fetch.hint') },
          h(Row, { label: t('enabled') },
            h(Switch, {
              checked: fetchSection.enabled,
              disabled,
              label: t('section.fetch'),
              onChange: (enabled) => setSection('fetch')({ enabled }),
            })),
          h(Row, { label: t('field.formats'), hint: undefined },
            h(Chips, {
              values: FORMATS,
              selected: fetchSection.formats,
              disabled,
              onToggle: toggleFormat,
            })),
          h(Row, { label: t('field.renderStrategy') },
            h(Select, {
              value: fetchSection.renderStrategy,
              disabled,
              label: t('field.renderStrategy'),
              options: RENDER_STRATEGIES.map((value) => ({ value, label: t(`opt.render.${value}`) })),
              onChange: (renderStrategy) => setSection('fetch')({ renderStrategy }),
            })),
          h(Row, { label: t('field.maxHtmlBytes'), fill: true },
            h(NumberInput, {
              value: fetchSection.maxHtmlBytes,
              disabled,
              min: 1024,
              step: 1024,
              label: t('field.maxHtmlBytes'),
              onChange: (maxHtmlBytes) => setSection('fetch')({ maxHtmlBytes }),
            })),
          h(Row, { label: t('field.timeoutMs'), fill: true },
            h(NumberInput, {
              value: fetchSection.timeoutMs,
              disabled,
              min: 1000,
              step: 1000,
              label: t('field.timeoutMs'),
              onChange: (timeoutMs) => setSection('fetch')({ timeoutMs }),
            }))),

        // ── Security ────────────────────────────────────────────────────────
        h(Card, { title: t('section.security'), hint: t('section.security.hint') },
          h(Row, { label: t('field.allowPrivateIps') },
            h(Switch, {
              checked: security.ssrf.allowPrivateIps,
              disabled,
              label: t('field.allowPrivateIps'),
              onChange: (allowPrivateIps) => setSection('security')({
                ssrf: { ...security.ssrf, allowPrivateIps },
              }),
            })),
          h(Row, { label: t('field.allowLoopback') },
            h(Switch, {
              checked: security.ssrf.allowLoopback,
              disabled,
              label: t('field.allowLoopback'),
              onChange: (allowLoopback) => setSection('security')({
                ssrf: { ...security.ssrf, allowLoopback },
              }),
            })),
          h(Row, { label: t('field.maxRedirects'), fill: true },
            h(NumberInput, {
              value: security.ssrf.maxRedirects,
              disabled,
              min: 0,
              label: t('field.maxRedirects'),
              onChange: (maxRedirects) => setSection('security')({
                ssrf: { ...security.ssrf, maxRedirects },
              }),
            })),
          h(Row, { label: t('field.blockSeverity') },
            h(Select, {
              value: security.injection.blockSeverity,
              disabled,
              label: t('field.blockSeverity'),
              options: SEVERITIES.map((value) => ({ value, label: t(`opt.sev.${value}`) })),
              onChange: (blockSeverity) => setSection('security')({
                injection: { ...security.injection, blockSeverity },
              }),
            }))),

        // -- Proxy egress -------------------------------------------------------
        h(Card, { title: t('section.proxy'), hint: t('section.proxy.hint') },
          h(Row, { label: t('enabled') },
            h(Switch, {
              checked: proxy.enabled,
              disabled,
              label: t('section.proxy'),
              onChange: (enabled) => setSection('proxy')({ enabled }),
            })),
          h(Row, { label: t('field.proxyMode') },
            h(Select, {
              value: proxy.mode,
              disabled,
              label: t('field.proxyMode'),
              options: PROXY_MODES.map((value) => ({ value, label: t(`opt.proxy.${value}`) })),
              onChange: (mode) => setSection('proxy')({ mode }),
            })),
          h(Row, { label: t('field.proxyEndpoint'), fill: true },
            h(TextInput, {
              value: proxy.endpoint ?? '',
              disabled,
              label: t('field.proxyEndpoint'),
              onChange: (endpoint) => setSection('proxy')({ endpoint }),
            })),
          h(Row, { label: t('field.proxyUsername'), fill: true },
            h(TextInput, {
              value: proxy.username ?? '',
              disabled,
              label: t('field.proxyUsername'),
              onChange: (username) => setSection('proxy')({ username }),
            })),
          h(Row, { label: t('field.proxyPassword'), fill: true },
            h(SecretInput, {
              value: proxy.password,
              disabled,
              label: t('field.proxyPassword'),
              placeholder: t('backend.apiKeyPlaceholder'),
              onChange: (password) => setSection('proxy')({ password }),
              t,
              ...(secretAt(['proxy', 'password']) ? { storedSet: true } : {}),
            })),
          h(Row, { label: t('field.clashConfigPath'), fill: true },
            h(TextInput, {
              value: proxy.clashConfigPath ?? '',
              disabled,
              label: t('field.clashConfigPath'),
              onChange: (clashConfigPath) => setSection('proxy')({ clashConfigPath }),
            })),
          h(Row, { label: t('field.clashBinaryPath'), fill: true },
            h(TextInput, {
              value: proxy.clashBinaryPath ?? '',
              disabled,
              label: t('field.clashBinaryPath'),
              onChange: (clashBinaryPath) => setSection('proxy')({ clashBinaryPath }),
            })),
          h(Row, { label: t('field.clashPort'), fill: true },
            h(NumberInput, {
              value: proxy.clashPort,
              disabled,
              min: 1,
              label: t('field.clashPort'),
              onChange: (clashPort) => setSection('proxy')({ clashPort }),
            }))),

        // -- Script --------------------------------------------------------------

        h(Card, { title: t('section.script'), hint: t('section.script.hint') },
          h(Row, { label: t('enabled') },
            h(Switch, {
              checked: script.enabled,
              disabled,
              label: t('section.script'),
              onChange: (enabled) => setSection('script')({ enabled }),
            })),
          h(Row, { label: t('field.headless') },
            h(Switch, {
              checked: script.headless,
              disabled,
              label: t('field.headless'),
              onChange: (headless) => setSection('script')({ headless }),
            })),
          h(Row, { label: t('field.humanize') },
            h(Switch, {
              checked: script.humanize,
              disabled,
              label: t('field.humanize'),
              onChange: (humanize) => setSection('script')({ humanize }),
            })),
          h(Row, { label: t('field.timeoutMs'), fill: true },
            h(NumberInput, {
              value: script.timeoutMs,
              disabled,
              min: 1000,
              step: 1000,
              label: t('field.timeoutMs'),
              onChange: (timeoutMs) => setSection('script')({ timeoutMs }),
            }))),

        // ── Model ───────────────────────────────────────────────────────────
        h(Card, { title: t('section.model'), hint: t('section.model.hint') },
          h(Row, { label: t('field.baseUrl'), fill: true },
            h(TextInput, {
              value: model.baseUrl,
              disabled,
              label: t('field.baseUrl'),
              placeholder: 'https://api.example.com/v1',
              onChange: (baseUrl) => setSection('model')({ baseUrl }),
            })),
          h(Row, { label: t('field.apiKey'), fill: true },
            h(SecretInput, {
              value: model.apiKey,
              disabled,
              label: t('field.apiKey'),
              placeholder: t('backend.apiKeyPlaceholder'),
              onChange: (apiKey) => setSection('model')({ apiKey }),
              t,
              ...(secretAt(['model', 'apiKey']) ? { storedSet: true } : {}),
            })),
          h(Row, { label: t('field.model'), fill: true },
            h(TextInput, {
              value: model.model,
              disabled,
              label: t('field.model'),
              placeholder: 'deepseek-chat',
              onChange: (value) => setSection('model')({ model: value }),
            }))),

        // ── save bar ────────────────────────────────────────────────────────
        h('div', { className: 'awk-foot' },
          h('span', {
            className: 'awk-foot-note',
            'data-tone': notice === undefined ? undefined : notice.tone,
            role: 'status',
          },
          notice !== undefined
            ? notice.text
            : dirty
              ? h('span', null, h('span', { className: 'awk-dot', 'aria-hidden': true }), t('unsaved'))
              : ''),
          h('button', {
            type: 'button',
            className: 'awk-btn',
            disabled: disabled || !dirty,
            onClick: discard,
          }, t('discard')),
          h('button', {
            type: 'button',
            className: 'awk-btn awk-btn-primary',
            disabled: disabled || !dirty,
            onClick: save,
          }, saving ? t('saving') : t('save'))));
    }

    // ── plugin ──────────────────────────────────────────────────────────────
    // `configForms` used to be listed here as a hard dependency, but this Harness
    // version has no such Client service (the slot owner passes the form instead);
    // an unsatisfied `inject` suspends the whole client half, which is why neither
    // config surface registered at all. Only the services that exist are listed.
    const inject = ['slots', 'locale'];

    /** The bundle-level cell: points at the row that owns the form. */
    function AwkBundleHint(props) {
      const { t, view } = props;
      const text = view === 'summary' ? t('summary') : t('rowHint');
      return h('p', { className: 'awk-hint', 'data-awk-config-hint': '' }, text);
    }

    function apply(ctx) {
      // Dictionaries are an effect: unload removes them with the plugin.
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'awk-webkit: dictionaries');

      // The stylesheet is an effect too, and one tag for the whole plugin: a
      // per-component tag would be re-created on every remount, and a tag left
      // behind by an unmounted component would outlive the plugin.
      ctx.effect(() => {
        const tagId = '@local/awk-webkit/client';
        if (typeof document === 'undefined') return () => {};
        if (document.querySelector(`style[data-plugin-css="${tagId}"]`) !== null) return () => {};
        const tag = document.createElement('style');
        tag.dataset.plugin = BUNDLE;
        tag.dataset.pluginCss = tagId;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => tag.remove();
      }, 'awk-webkit: styles');

      // `bind` is captured once; it resolves against the active locale on every
      // call, so a language switch needs no re-registration.
      const bound = ctx.locale.bind(NS);
      const t = (key) => bound(key);

      // (1) The configuration form. Settings projects a Config only for a
      //     **host-level row**, and the Plugin Manager renders that row's form in
      //     `plugins.row.config` under the key `<bundle>#<row id>`. This is the
      //     real editor: it receives the Host-owned `form` (state + mutate).
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: ROW_CONFIG_KEY,
        locale: NS,
      }, (props) => h(AwkConfigPanel, { ...props, t, view: 'page', ctx })));

      // (2) The bundle's own cell on its detail page. The page renders it without
      //     a form (this Harness version has no bundle-level config source), so it
      //     explains where the editor is instead of showing a dead form.
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE,
        locale: NS,
      }, (props) => h(AwkBundleHint, { ...props, t })));
    }

    return { inject, apply };
  },
});
