# 删除会话 / Delete session

为 DSH Web 界面的每个会话行增加“删除会话”操作。DSH 原生只支持归档会话，本插件补上真正的删除：确认后移除会话日志和所有指向它的导航、缓存状态。

Adds **Delete session** to every session row's **⋯** menu in the DSH Web UI. DSH itself only archives sessions; this bundle adds a confirmed, owner-only deletion of the conversation log and the navigation/cache state that points at it.

## 使用 / Usage

1. 在左侧会话列表的某一行打开 **⋯** 菜单。/ Open the **⋯** menu on a session row.
2. 选择 **分叉会话** 正下方的 **删除会话**。/ Choose **Delete session** directly below **Fork session**.
3. 在确认框中核对会话标题，然后选择 **删除会话**。/ Check the session title in the confirmation dialog, then choose **Delete session**.

删除成功后会通过宿主共享提示告知结果，会话行随即从侧边栏消失；若删除的是当前打开的会话，界面会请求在它原来的工作区打开一个新的空白会话。若日志已删除但部分导航或缓存清理失败，提示会说明清理不完整。删除期间请刷新其他已打开同一会话的浏览器标签页。

After a successful delete the host's shared toast confirms it and the sidebar row disappears. If the deleted session was open, the UI is asked to open a fresh blank session in its original workspace. If the log was removed but some navigation or cache cleanup failed, the toast says cleanup was incomplete. Refresh other browser tabs that were showing the deleted session.

The action is intentionally UI-only: the plugin registers no agent tool, so deletion always goes through the owner's confirmation dialog.

## 会删除什么 / What is removed

- `sessionPersistence` 中该会话的 JSONL 日志目录。/ The session's JSONL log directory under `sessionPersistence`.
- Workspace 注册表里的成员位置、归档标记和置顶标记。/ Its Workspace membership, archive flag, and pin flag.
- `session_projcache` 中该会话的投影缓存。/ Its row in the `session_projcache` projection cache.
- 该会话在当前 Harness 进程中的活动 Agent（仅在它已空闲时）。/ Its live Agent in this Harness process, only when that Agent is idle.

## 限制 / Limits

- 仍有运行中工作的会话（回复、子代理、后台任务，或指向它的定时任务）会被拒绝删除；请先停止这些工作。/ A session with running work — a turn, subagents, background jobs, or active scheduled tasks targeting it — is refused. Stop that work first.
- 仅支持 JSONL 会话持久化后端，即 DSH 默认的 `dsh-session-persistence-jsonl`。/ Only the JSONL persistence backend (DSH's default) is supported. Other persistence backends return an explicit error.
- 不会删除：工作区目录中的文件、会话引用的附件、分叉会话、子代理或旁支会话、已结束的定时任务记录，以及其他会话或插件中对本会话的引用（例如 LiveShare 分享、自定义持久搜索索引）。/ It does not remove workspace-directory files, attachments, forked sessions, subagent or side-chat sessions, ended schedule records, or references held by other sessions and plugins (for example LiveShare shares or a separately configured persistent search index).
- 删除当前 Harness 进程加载中的空闲会话时，会先释放该 Agent；如果当前 DSH 版本的 Agent 生命周期实现发生变化而无法释放，插件会拒绝删除并提示重启 Harness 后再试。/ Deleting an idle session that is loaded in this process first releases that Agent. If a DSH change makes that release unavailable, deletion refuses the loaded session and asks you to restart Harness and try again.
- 只有本地所有者会看到并可以调用删除入口。/ Only the local owner sees and can invoke the delete action.
- 会话日志删除后，如果部分导航或缓存清理失败，插件会显示“清理不完整”的提示，而不会声称全部成功。/ If some navigation or cache cleanup fails after the log is removed, the plugin reports an incomplete cleanup instead of claiming full success.
- 已在其他标签页中打开同一会话时，那些标签页不会自动切换；请刷新它们。/ Other browser tabs already showing the same session are not automatically switched; refresh them.
- 删除不可撤销；确认前请核对会话标题。/ Deletion is irreversible; check the session title before confirming.

## Compatibility

Written for DSH `0.3.0-rc.2` (`engines.dsh: ^0.3.0-rc.2`) on the Web/Desktop profile. The plugin needs the Host services `webServer`, `sessionPersistence`, `workspaceRegistry` (optional cleanup), `storageDomain` (optional cleanup), and the browser packages `dsh-client-ui-workspace`, `dsh-client-ui-layout`, `dsh-client-ui-context-menu`, `dsh-api-remote-access`, and `dsh-client-locale`.
