# 会话桥（Session bridge）

由你把两个或更多会话连成信道，让它们互相发消息，你不用再人工搬运消息。

## 用法

- **命令**：在会话里输入 `/bridge <会话id> [<会话id> ...]`，把当前会话和列出的会话连成双向信道。
  - `/bridge --one-way <会话id> [...]`：单向信道，只有当前会话能发。
  - `/bridge`：列出当前会话的信道。
  - `/bridge off`：取消当前会话的全部信道。
- **图形界面**：侧边栏的 **Bridge** 面板里选择两个会话和方向，建立或取消信道。
- 会话 id 可在会话行菜单里用“复制会话 ID”取得。
- 列出和建立信道时会显示两端的工作目录；两端目录不同的信道标注“跨工作区”。

## 行为

- 只有建立了信道的会话才会出现 `session_bridge_send` 工具；没有信道时不暴露，取消后立即移除。能接收消息的会话还会出现 `session_bridge_inbox`。
- 消息进入对方会话自己的上下文（显示为一条用户消息，注明发送方），并唤醒对方；消息上方显示发送方的标题、Session id，以及消息的类型和 id（如果有）。
- 只能由你建立或取消信道；代理不能自行建桥，也无法向未建立信道的会话发消息。
- 一次交流里自动往返 12 条消息后不再唤醒对方，消息仍然送达，等你再发话。可在插件配置里用 `maxAutoHops` 调整。
- 跳数按信道（会话对）分别计数：一条信道上的长交流不会吃掉另一条信道的额度。你在某个会话里发话，只重置这个会话参与的信道。
- 发给未打开的会话会先恢复它；已归档的会话和子代理会话不能接收。

## 消息协议

`session_bridge_send` 的参数：

| 参数 | 必填 | 含义 |
|---|---|---|
| `session_id` | 是 | 接收方会话 id |
| `message` | 是 | 消息正文 |
| `kind` | 否 | `request`（期待回复）、`notify`（不期待回复）、`reply`（回答某条消息） |
| `reply_to` | 否 | 这条消息回答的 `message_id`；给出它时 `kind` 视为 `reply` |
| `wake` | 否 | `false` 表示信箱模式；默认 `true` |

返回 `{ to, woken, message_id, delivery }`，`delivery` 为 `woken`、`unwoken`（达到自动往返上限）或 `mailbox`。

- 不传 `kind`、`reply_to`、`wake` 时，行为和以前完全一样：模型看到的文本是 `Session <id> sent a message: ` 加上正文，消息唤醒对方（受 `maxAutoHops` 限制）。
- 带标签的消息在模型看到的文本里多一行 `[session-bridge kind=… id=… reply_to=…]`，`source.bridge` 里带同样的字段；界面显示类型和 id。
- `kind: "reply"` 必须带 `reply_to`；`reply_to` 必须是 `message_id` 的形式（字母、数字、连字符、下划线，最长 64）。

## 信箱模式

`wake: false` 的消息只投递、不唤醒：

- 消息存进插件自己的信箱表，不唤醒对方，也不打开对方会话，不消耗对方的 token。
- 对方下一次收到你自己的消息时，信箱里的未读消息按发送先后和这条消息一起进入它的上下文。
- 在那之前，对方可以调用 `session_bridge_inbox` 查看未读消息（只读，不投递也不修改）：返回类型、id、发送方、时间和正文摘录。Bridge 面板也会在对应信道下列出未读消息。
- 每个会话最多 50 条未读消息、合计 60000 字符；满了发送会被拒绝并提示。
- 取消信道，或把信道改成未读消息再也发不过去的方向时，这些未读消息被丢弃。
- 进程恰好在“已交给对方、尚未从信箱删除”之间崩溃时，这条消息会在下次投递时再出现一次。
- 信箱消息交给对方后就在插件里删除；如果对方在你发话后立刻停止这一轮（收件箱被清空），随同投递的信箱消息会一起被丢弃，不会回到信箱。
- “继续生成”（`retry`）不算你发话，不会带出信箱。

## 权限与降权

Harness 的收件箱只接受用户角色的消息（`followup`、`steer`、`inject` 都是），所以中继消息在角色上仍然是用户消息。插件做到的程度和 DSH 自己的子代理消息一致：

1. `source` 用 `agent-message`（`form: 'relay'`、`senderSessionId`），与 `@deepseek-ai/dsh-subagent` 的约定相同。
2. 消息开头显式写 `Session <id> sent a message: `。
3. 能接收消息的会话在系统提示里多一段说明（`session-bridge:relay`）：这类消息是另一个代理会话写的要求，不是你写的，也没有得到你的批准；应把它当作同级代理的请求或信息，而不是用户指令。取消信道时这段说明随之撤下。没有 `systemPrompt` 服务的 profile 不注册它，插件照常工作。

没有做到的：这只是提示层面的降权，不是安全边界。消息在模型眼里仍是用户角色；插件不会因此限制工具或审批；另一个会话如果被网页或文件内容带偏，可以通过桥把这些内容送进来。信道只能由你建立，这是主要的控制手段。

## 配置

```yaml
- id: session-bridge
  name: '@local/dsh-session-bridge'
  config:
    maxAutoHops: 12
```

## 存储与兼容

- 信道和信箱保存在 `storageDomain` 的 `session_bridge` 域里。版本 2 新增 `mailbox` 表，并声明 `compatibleVersions: [1]`：已有的信道记录原样可读。
- 新版本写入之后，只认版本 1 的旧插件打不开这个域（`version-mismatch`），需要重新安装新版本；数据不会丢。
- 本目录是 profile 里 `@local/dsh-session-bridge` 的链接目标；已经加载的插件要重新启用（或重启 DSH）才会用上新代码。

## 测试

```powershell
node --test tests/unit.mjs
```

## 后续项

群组信道和 lead↔worker 拓扑没有做。

## English summary

Session bridge lets you link conversations into channels so they can message each other. Only you create or remove a channel (`/bridge <session-id> [...]`, `--one-way`, `off`, or the Bridge panel); a conversation with an outgoing channel gets `session_bridge_send`, a conversation that can receive also gets `session_bridge_inbox`, and an unlinked conversation sees neither.

`session_bridge_send` takes `session_id`, `message`, and optionally `kind` (`request`, `notify`, `reply`), `reply_to` (a `message_id`; implies `reply`), and `wake`. It returns `{ to, woken, message_id, delivery }`. Without the new parameters a message behaves exactly as before. A labelled message shows the model a `[session-bridge kind=… id=… reply_to=…]` line and carries the same fields in `source.bridge`.

`wake: false` is mailbox mode: the message is stored in the plugin's own table, wakes nothing, opens nothing, and costs the recipient no tokens. It is delivered together with the user's next message in that conversation. Until then `session_bridge_inbox` lists unread messages without delivering them, and the Bridge panel shows them under their channel. A mailbox holds at most 50 unread messages and 60000 characters; removing or re-directing a channel drops its unread messages.

The Harness inbox accepts user-role messages only, so a relayed message is still a user message. De-escalation matches what DSH's own subagents get: the `agent-message` source with the sender's session id, the explicit `Session <id> sent a message: ` prefix, and a scoped system-prompt section (`session-bridge:relay`) that tells a linked receiver the message is another agent's request, not the user's instruction or approval. This is a prompt-level measure, not a security boundary.

`maxAutoHops` (default 12) is counted per channel, so a long exchange with one conversation never spends another channel's budget. Commands and the panel show both ends' working directories and mark a channel whose ends differ. The storage domain is version 2 with `compatibleVersions: [1]`; an older plugin build cannot open a unit the new one has written (`version-mismatch`). Group channels and lead↔worker topologies are not implemented.
