# 子智能体续跑（Subagent resume）

`@local/dsh-subagent-auto-resume` 是一个 Host-only 的 DSH 0.3.0-rc.2 插件，用来在 DSH 重启后自动续跑被中断的**可继续子智能体**。

它补充的是内置 `@deepseek-ai/dsh-session-auto-resume` 的空白：后者只给普通会话写运行标记，明确不处理 `origin: subagent` 的子 Agent 会话。本插件单独为子 Agent 会话维护运行标记，并在重启后把它们重新挂回原来的子智能体树。

## 它做了什么

1. 监听所有子 Agent 会话的 `turn/start` / `turn/end`，把“正在运行”的子 Agent 写入 KV 存储域 `subagent_auto_resume` 的 `running` 表；正常完成、报错、被拒绝或被用户取消的回合会删除标记，Host 关停或崩溃留下的未结束回合保留标记。启用插件时已经在运行的子 Agent 也会被补上标记。
2. Host 下次启动时扫描标记，对仍处于中断尾部的**可继续**子 Agent，通过 `ctx.subagents.prompt()` 让真正的子智能体管理器冷恢复它。这样 `subagent/start`、收件箱、容量槽、活动归属和结算通知都由管理器照常接管，完成通知会回到它的直属父级。
3. 如果树根会话（普通主会话）此刻不在线：
   - 树根自身也是被中断的（例如主会话被内置“会话续跑”接管前），插件等待树根恢复为在线，不绕过内置续跑的 `ask` / `off` 策略；
   - 树根最后的回合已经正常结束（主会话空闲时子 Agent 仍在跑），且当前组合有 `sessionController`，插件会先加载这个空闲树根，再恢复子 Agent。
4. 当内置“会话续跑”把旧版续跑消息交给主会话进入步骤时，插件会把其中已经过时的句子“Subagents that were running were interrupted too and will not reply on their own; …”替换成“被中断的可继续子 Agent 正在自动恢复，不要重复发续跑消息或重复委派”的说明。原始 `user/message` 记录会随替换后的内容写入日志，模型只看到准确的信息。
5. 恢复前会重新读取存储日志：若标记对应的最后一个回合其实已经正常结束，就只忘记标记，不会多余地启动新回合；若子 Agent 已被其他人（例如主 Agent 的 `send_message`）续上回合，待处理的自动恢复会被取消，避免重复输入。

### 为什么不能只靠“重发中断报错”

DSH 恢复会话时，内置的尾修复会把未结束的回合补成 `interrupted`，并为缺失结果的工具调用写入 `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED` 错误结果；这只把日志补齐并告诉模型哪些调用不能盲目重试，本身**不会**启动新回合，也不会让子 Agent 重新属于某个树根。

本插件依赖这套尾修复来判断“上一次回合是否真的被中断”，但续跑动作必须经过子智能体管理器的冷恢复入口（`ctx.subagents.prompt()`）。直接调用 `ctx.agents.resume()` 或只往日志里重发一条错误，会绕过管理器的 Activation、收件箱、容量控制和结算通知，父级将收不到完成消息。因此实现是“持久运行标记 + 中断尾判定 + 经管理器的续跑消息”，不是简单重复发送错误。

## 配置

在 profile 的 `cordis.patch.yml` 中按行 id 覆盖（会替换整份 `config`，省略的字段取默认值）：

```yaml
- id: subagent-auto-resume
  name: '@local/dsh-subagent-auto-resume'
  config:
    policy: resume          # 'resume'（默认）或 'off'
    concurrency: 2          # 同时恢复的子 Agent 上限，正整数，默认 2
    rewriteRootMessage: true # 是否改写内置续跑消息中的过时子 Agent 句子，默认 true
    # continuationText: '自定义的续跑提示文本；默认是一条英文的自动恢复说明'
```

- `policy: 'off'`：不启动自动恢复，也不改写主会话消息；但插件仍会跟踪运行标记，方便再次切回 `resume`。切换通常需要重新加载插件或重启 Host。
- 恢复后的子 Agent 收到的续跑消息来源是普通用户消息（通过 `subagents.prompt` 的 `user` 来源），在子会话界面中显示为一条用户后续消息，会增加模型调用。
- 修改配置后可在插件页关闭再启用该行（或重启 Host）使配置重载。

## 安装

插件是无依赖的本地包，位于本目录。可在 DSH 的 **插件 → 添加插件** 选择本目录，或使用插件管理器 `install_bundle` 指向本目录。安装后组合行 id 为 `subagent-auto-resume`。

## 适用范围与已知边界

- 只恢复**本地、可继续**的子 Agent（`spawn` / `fork` 进程内提供方）。一次性子会话和外部（ACP 等）子 Agent 没有可恢复的本地 Activation，遇到标记时会被跳过并清理。
- 子 Agent 的中断尾判定与内置主会话续跑一致：未结束（`open` / 补出的 `interrupted`）以及因 Host 关停而出现的 `aborted: disposed` / `aborted: parent` 才算被中断。正常完成、报错、受阻、用户取消的回合不会被自动重启。
- 树根必须最终在线：如果内置主会话续跑设为 `ask` 且用户尚未决定，或组合里没有 `sessionController` 且主会话未打开，子 Agent 会保持等待，直到主会话恢复在线时才继续。本插件不会越过主会话的恢复确认。
- 插件必须在此前发生中断的 Host 进程运行期间处于启用状态，才会写有运行标记；启用时已经在运行的子 Agent 会被补标记。禁用插件前历史上已经存在、但没有标记的旧子会话不会被盲目唤醒。
- 未单独实现“快速崩溃循环时询问用户”的界面。若主会话自身也是中断状态，内置续跑的默认 `ask` 会先拦住它；若主会话已正常结束而只是某个子 Agent 导致反复崩溃，重启后插件会再次尝试该子 Agent。遇到这种情况可把 `policy` 设为 `off` 或停用插件。
- 多级子 Agent 也记录并恢复（按创建深度从浅到深排队），但冷恢复的完成通知只送给当时在线的直属父级；若某个非中断的中间父级本身已离线，只有最上层树的直属在线父级会收到恢复出的子级通知。核心桌面 profile 默认只允许 1 层委派，通常不会触发这个边界。
- 不改写第三方插件已经改写过的续跑消息；只匹配内置 `session-auto-resume` 的那句原文。

## 文件结构

- `index.js`：Host 插件实现（无第三方依赖，只用 `ctx.*` 公共 Host 服务和版本化 KV 域）。
- `cordis.patch.yml`：bundle 插入行 `subagent-auto-resume`。
- `package.json`：manifest、版本约束 `engines.dsh: ^0.3.0-rc.2`、资源导出。
- `locale/zh.json`、`locale/en.json`、`icon.svg`：插件管理器显示信息。
- `tests/unit.mjs`：不依赖真实 Host 的状态机/边界单元验证。

## 验证

在本插件目录执行 `node tests/unit.mjs`。真实 Host 重启请在隔离环境单独验证。
