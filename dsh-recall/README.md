# Recall 历史检索

只读检索当前 DSH Home 下全部可读的 v4 JSONL 会话历史：既包括当前会话，也包括同一 DSH Home 下的其他会话、其他工作区、子代理会话，以及已被压缩或遮蔽的原始事件。

插件同时提供两条入口，共用同一套零依赖核心：

1. 模型可直接调用的 `recall` 工具（Host 侧，合并实时内存会话与持久化日志）。
2. 终端 CLI：在 DSH 模型 shell 调用（`pwsh` / `bash` 工具）中通过 `DSH_RECALL_BIN` 调用；持久交互终端直接调用随包脚本。CLI 只读持久化日志。

插件从不修改会话日志。为了让重复检索变快，它会在 DSH Home 下维护一份**派生缓存**（见下文「派生缓存」）；缓存可以随时删除或关闭，检索结果不依赖它。

## 模型工具：`recall`

在任意会话中让模型调用 `recall`：

| 操作 | 参数 | 返回 |
|---|---|---|
| `search` | `query`：一个关键词或短语，或最多 8 个候选组成的数组（候选之间是「或」）；可选 `session_id`、`limit`（默认 10，最大 50）、`scope` | 不传 `session_id` 时，每个命中会话返回最强的一条事件；传 `session_id` 时，返回该会话内逐条命中事件。 |
| `list` | 可选 `limit`（默认 20，最大 100）、`scope` | 按最近活动时间倒序的会话列表，带标题、工作目录、事件数、轮次数、父子关系与 live 状态。 |
| `read` | `session_id`、`seq`；可选 `before`、`after`（各默认 2，最大 50）、`format`、`max_chars` | 目标事件（`format: "raw"` 默认返回完整原始 JSON，可能很大；`format: "text"` 只返回它的可检索文本，按 `max_chars` 截断，默认 20000，最大 100000），以及前后事件的摘要和可见性标记。 |

典型流程：

1. `recall({action:"search", query:"某段记得的文字"})` —— 找到会话 id 和事件 seq。
2. `recall({action:"search", query:"某段文字", session_id:"<id>"})` —— 查看该会话内的所有命中。
3. `recall({action:"read", session_id:"<id>", seq:42, before:3, after:3})` —— 读取完整事件及上下文；只要正文时用 `format:"text"`。

结果中的 `surface` 有三种：

- `current`：当前模型可见上下文中的事件。
- `shadowed`：被压缩、替换或遮蔽的旧事件，仍可搜索和读取。
- `log-only`：只存在于日志中、不进入模型上下文的事件。

`scope`（`search` 与 `list`）：

- `"all"`（默认）：当前 DSH Home 下全部会话，跨工作区。
- `"workspace"`：只包含工作目录与当前会话相同的会话。

## 终端 CLI

在 DSH 的模型 shell 调用中，插件通过 `shellEnv` 暴露 `DSH_RECALL_BIN`（Windows 上是 `recall.cmd`）：

```powershell
& $env:DSH_RECALL_BIN search "只读 检索"
& $env:DSH_RECALL_BIN search "关键结论" --or "别名" --session <session-id> --limit 20
& $env:DSH_RECALL_BIN list --limit 10
& $env:DSH_RECALL_BIN read <session-id> 42 --before 3 --after 3
& $env:DSH_RECALL_BIN read <session-id> 42 --text
& $env:DSH_RECALL_BIN search "token" --json
& $env:DSH_RECALL_BIN index
```

`DSH_RECALL_BIN` 只由 DSH 的模型 shell 调用注入。`terminal_open` 等持久交互终端不经过这层环境注入，请在持久终端里直接调用绝对路径。在插件根目录运行 `.\bin\recall.cmd`：

```powershell
& ".\bin\recall.cmd" search "关键词"
```

完整用法：

```text
recall search <query...> [--or <query>]... [--session <id>] [--limit <n>] [--cwd <dir>] [--json]
recall list [--limit <n>] [--cwd <dir>] [--json]
recall read <session-id> <seq> [--before <n>] [--after <n>] [--text] [--max-chars <n>] [--json]
recall index [--rebuild] [--budget-ms <n>] [--quiet] [--json]
```

通用选项：

- `--root <dir>`：会话目录；默认依次取 `DSH_RECALL_SESSIONS_ROOT`、`$DSH_HOME/sessions`、`~/.dsh/sessions`。
- `--no-cache`：不读也不写派生缓存，完全走全量扫描（环境变量 `DSH_RECALL_NO_CACHE=1` 对所有入口等效）。
- `--cache-dir <dir>`：缓存目录；默认是会话目录旁边的 `recall-cache`；没有传 `--root` 时可用 `DSH_RECALL_CACHE_DIR` 指定。
- `--budget-ms <n>`：`search` / `list` 本次调用最多花多少毫秒补建缓存条目（默认 15000）；`index` 默认不限。
- `--stats`：把耗时和缓存统计打印到 stderr。

在 DSH shell 中，包装脚本会优先使用 `DSH_NODE_EXECUTABLE` 并设置 `ELECTRON_RUN_AS_NODE=1`；普通终端中优先使用 PATH 里的 `node`。

## 检索语义

- **字面匹配**：查询里的正则符号、引号、`OR`、`*` 等都当普通文字，不会被解释为语法。
- **忽略大小写**：与正则 `i` + `u` 相同的大小写等价规则。
- **空白宽松**：查询里的空白匹配文本中的任意连续空白（空格、换行等）。例如 `只读 检索` 可匹配 `只读\n检索`。
- **中文子串**：直接扫描语义文本，因此能匹配句子中间的 `只读检索` 等中文子串（不依赖分词 token）。
- **多个候选**：`query` 为数组时，事件只要被任一候选命中就算命中，出现次数是各候选之和；只差 ASCII 大小写的候选视为同一个。
- 搜索的语义字段对齐 DSH 内置 session-query 提取器：用户消息文本、助手消息文本、工具调用名与参数、工具结果文本及错误名/错误码、待办、轮次错误。`session/title` 用于结果标题，但不参与搜索；推理块、图片内容也不参与搜索，但 `read` 返回的原始事件仍包含它们。搜索是**字面**匹配，不做语义联想；较长的问题句可能无法命中，优先使用有辨识度的词或短语。
- **原始日志范围**：搜索与列表直接读取完整原始日志，不按当前上下文窗口、压缩状态或 workspace 过滤（除非显式传 `scope: "workspace"` / `--cwd`）；已被替换的事件照样参与搜索。范围限于当前 DSH Home 下可读的 v4 JSONL 日志，损坏或不支持的日志会被跳过并警告。
- `search` 不带 `session_id` 时，每个会话只展示一条最佳匹配，但计数包含该会话全部命中事件；把返回的会话 id 传给 `session_id` 可查看逐条命中。
- 输出是有界的：分别受 `limit` 与 `before`/`after` 约束；被截断时结果会明确提示。`search` 上限 50（会话或事件），`list` 上限 100 且没有 offset/翻页参数。

## 派生缓存

缓存只是加速手段：任何一步失败都会退回全量扫描，检索结果与没有缓存时逐项相同（测试对每个查询做了对比）。

- **位置**：默认 `<会话目录>/../recall-cache`，即 `$DSH_HOME/recall-cache`；可用 `DSH_RECALL_CACHE_DIR`、CLI `--cache-dir` 或插件配置 `cacheDir` 指定。
- **内容**：每个会话两份文件——`<会话>.meta`（来源文件大小与 mtime、会话摘要、表面状态、一个 n-gram Bloom 签名）和 `<会话>.dat.<代号>`（每条有语义文本的事件一条记录，Zstandard 分帧压缩）。缓存里的文本与日志里的语义文本相同，敏感程度相同。
- **校验**：每次调用对每个日志做一次 `stat`；大小与 mtime 都一致才直接用缓存，否则更新。日志是追加写的，更新时只解码新增的帧并重写该会话的缓存；前缀被改写、数据文件缺失或长度不符时整体重建。
- **剪枝**：签名只用来跳过不可能命中的会话（缺的 n-gram 一定不在该会话里）。两字符的纯 ASCII 词和单字符词没有可用的 n-gram，这种查询会扫描全部缓存文本，结果不变。
- **不缓存的日志**：末尾有残缺帧（崩溃残留）、末尾停在行中间、无法解压、版本不是 v4 的日志。这些日志每次都走全量扫描，行为与旧版一致。
- **并发**：更新某个会话前先拿到它的锁文件；数据文件从不原地修改，新文件写好后才原子替换指向它的元数据。Host 工具、CLI 和后台索引同时运行时不会读到半成品。
- **补建预算**：`search` / `list` 每次调用最多花 `indexBudgetMs`（默认 15000）补建过期条目，超出预算的会话本次仍走全量扫描。冷缓存时前几次调用仍然较慢，之后稳定。
- **`recall index`**：不限预算地补建全部条目，并清理已不存在会话的缓存；同一时间只允许一个 `index` 进程。
- **后台预热**：插件加载 3 秒后会在后台启动一次 `recall index`（分离进程），只做它自己该做的补建；配置 `warmUp: false` 可关闭。
- **体积**：本机 612 个会话、约 726 MB 压缩日志，缓存约 200 MB；删除整个目录即可重新生成。

关闭缓存的三种方式：环境变量 `DSH_RECALL_NO_CACHE=1`（对所有入口生效，优先级最高）、CLI `--no-cache`、插件配置 `cache: false`。

## 只读与数据边界

- 核心读取日志只调用 `fs.readdir`、`fs.stat`、`fs.readFile`、Zstandard 解压与 JSON 解析；不调用任何写入、重命名、删除、追加 API，也不打开 SQLite。缓存的写入只发生在缓存目录内。
- Host 的 `recall` 工具会先读取需要的 live Session 的只读快照，用内存事件覆盖对应持久化会话（并包含尚未落盘的尾部和 live-only 会话），其余会话来自持久化日志或缓存。指定了 `session_id` 的 `search` / `read` 只读取那一个 live 会话。
- Host 工具在检索时会排除“正在执行的这一次 `recall` 工具调用”自身的事件与对应 `tool-call` 内容块（包括 `assistant/message` 中的调用块、`tool/call` 与 `tool/result`），保留同条助手消息里的普通文本；这样查询文字不会因为出现在本次参数里而总是自匹配。历史中已经完成的 `recall` 调用仍可被检索。
- 独立 CLI 只读取已持久化日志；当前会话尚未切片的尾部（若未落盘）不在 CLI 结果中。
- 插件以当前 DSH 进程的权限读取会话日志。拥有模型工具调用权，就等价于可读取该 DSH Home 中全部会话的历史内容；不要在不可信的多租户环境中默认开启。
- `recall` 工具是全局注册的，不按调用者的 `cwd` 做 workspace 权限隔离（这是实现跨工作区“其他会话”检索的必要设计，也是显式风险）。只需本工作区时传 `scope: "workspace"`，或改用 DSH 内置的 `session_search` 系列工具，或按需禁用本插件。
- 检索结果包含工作目录、会话 id 和原始事件内容，属于敏感数据；其他会话里抓取过的网页或文件内容也会经检索结果进入当前上下文，请按所用模型的隐私边界使用。

## 支持范围与性能

- 经 DSH `0.3.0-rc.2` 验证；插件清单声明 `engines.dsh: ^0.3.0-rc.2`。
- 读取 `DSH_HOME/sessions/<project>/<encoded-session-id>/session.v4.jsonl.zstd`，也支持未压缩的 `session.v4.jsonl`。一个 `.zstd` 文件里的连接式 Zstandard 帧按帧头显式拆分解码；较新的 Node 24 支持整段解码时使用整段快路径并校验首尾帧，较旧的 Node 24 逐帧回退。崩溃残留的不完整尾帧会按 DSH 的 flush 语义尽量恢复其中完整的 JSONL 记录，无法恢复的部分会给出警告。
- Host 工具默认读取 `$DSH_HOME/sessions`（支持 `~` 展开），也识别 `DSH_RECALL_SESSIONS_ROOT`。如果 profile 自定义了 JSONL persistence root，启动 Host 前请把 `DSH_RECALL_SESSIONS_ROOT` 设为该 root，或给 CLI 传 `--root`；否则会扫描错目录并返回空结果。
- 不读取其他格式（例如未来 v5，或 SQLite 持久化库）。全量 `search` / `list` 遇到不支持、损坏或无法读取的日志会跳过并在结果末尾给出警告，不会让整个搜索失败；按会话指定 `session_id` 的 `search` / `read` 会直接抛出明确错误（如 `UNSUPPORTED_FORMAT`、`READ_FAILED`）。只含 v5 等的目标不再误报为“不存在”。
- 每个会话目录只选择代数最高的 `session.vN.jsonl[.zstd]` 文件。当前仅解析 v4。
- 本机实测（2026-12-18，612 个会话、约 726 MB 压缩日志、缓存约 200 MB，普通 Node 24.20 的 CLI，机器同时在跑其他任务）：

  | 操作 | 无缓存 | 缓存就绪后 |
  |---|---|---|
  | `search` 罕见词 | 16.5 s | 0.9 s |
  | `search` 常见英文词 | 20.3 s | 3.4–5.8 s |
  | `search` 常见中文词 | 25.9 s | 1.8 s |
  | `list` | 93 s | 0.5–0.8 s |
  | `read` | 约 0.3 s | 约 0.3 s（不经过缓存） |

  冷缓存时 `recall index` 全量建索引本机用时 58–87 s。这些是单机测量值，不是性能承诺；耗时随历史规模增长，常见词命中大多数会话时仍要扫描全部缓存文本。

## 配置

```yaml
- id: local-recall
  name: '@local/dsh-recall'
  config:
    cache: true            # false：完全不读不写派生缓存
    cacheDir: ''           # 留空使用默认目录
    indexBudgetMs: 15000   # 每次 search/list 补建缓存的时间预算
    warmUp: true           # 启动后后台补建一次缓存
    defaultScope: all      # workspace：search/list 默认只查本工作目录
```

## 安装

在 DSH 的 Plugins 页面选择 **Add plugin** 并指定本目录，或使用 `plugin_manager`：

```json
{ "action": "install_bundle", "target": "<dsh-recall 的绝对路径>" }
```

安装后 bundle 会插入全局 Host 插件 `local-recall`（`@local/dsh-recall`），工具 `recall` 对每个会话可见；如果 profile 挂载了 `shell-env`，终端还会得到 `DSH_RECALL_BIN`。禁用或移除该 bundle 即移除工具和该环境变量，不会删除任何历史数据，也不会删除缓存目录。

## 测试

自动化测试使用临时合成日志，不需要真实会话数据：

```powershell
node --test tests/recall.test.mjs tests/recall-cache.test.mjs
```

`recall.test.mjs` 在关闭缓存的条件下固定全量扫描的行为，并断言会话目录逐字节不变；`recall-cache.test.mjs` 对每个查询对比缓存与全量扫描的结果，并覆盖追加更新、损坏回退、锁、预算、多候选、scope、文本模式 `read` 与 CLI。

## 文件

- `index.js`：Host 插件、`recall` 工具注册与后台预热。
- `lib/recall-core.mjs`：发现、解码、解析、全量扫描路径、结果渲染。
- `lib/recall-cache.mjs`：派生缓存的读写、追加更新、锁与清理。
- `lib/recall-signature.mjs`：大小写折叠与 n-gram Bloom 签名。
- `lib/recall-events.mjs`：查询编译、语义文本提取、表面分类、命中构造。
- `lib/recall-zstd.mjs`：Zstandard 分帧解码与压缩。
- `lib/recall-error.mjs`：带稳定错误码的异常类型。
- `bin/recall.mjs`：Node CLI；`bin/recall.cmd`、`bin/recall`：平台包装脚本。
- `cordis.patch.yml`：bundle 插入行；`locale/` 与 `icon.svg`：插件管理页展示资源。

## English summary

Recall is a DSH Host plugin and terminal CLI for searching every readable v4 JSONL session log in the current DSH home, across workspaces and subagents, including compacted/shadowed events. The `recall` tool exposes `search` (one text or up to 8 alternatives combined with OR), `list`, and `read` (`format: "text"` for searchable text within `max_chars`); `scope: "workspace"` limits search and list to the caller's working directory. DSH model shell calls get `DSH_RECALL_BIN`; persistent terminals invoke the installed `bin/recall.cmd` directly. Recall never edits session logs. A derived, rebuildable cache under `<DSH_HOME>/recall-cache` (metadata plus Zstandard-compressed searchable text per session, validated by log size and mtime, updated incrementally on append) makes repeat searches fast; any cache failure falls back to the full scan, so results never depend on it. Disable it with `DSH_RECALL_NO_CACHE=1`, `--no-cache`, or `cache: false`; build it ahead of time with `recall index`. Other log formats and non-semantic fields are not searchable; raw reads may be large. See the Chinese sections above for exact limits, examples, and verification notes.
