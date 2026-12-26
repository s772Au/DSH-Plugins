# DSH Plugins

[![Checks](https://github.com/s772Au/DSH-Plugins/actions/workflows/checks.yml/badge.svg)](https://github.com/s772Au/DSH-Plugins/actions/workflows/checks.yml)

七个可以分别安装的 DeepSeek Harness 社区插件。适合同时维护多个会话、经常需要找回上下文或管理子智能体的用户。

Seven independently installable community plugins for DeepSeek Harness (DSH). Start with Recall to find a past decision, then use Session Bridge to relay it to another conversation.

## 选一个插件试用

| 插件与安装目录 | 能做什么 | 使用前注意 |
| --- | --- | --- |
| [Recall](dsh-recall/) | 搜索历史会话，按事件定位原文，提供 CLI | 可读同一 DSH Home 下其他会话的内容 |
| [Session Bridge](dsh-session-bridge/) | 将会话连成通道，支持即时消息和不唤醒对方的信箱 | 只连接互相信任的会话 |
| [Subagent Auto Resume](dsh-subagent-auto-resume/) | Host 重启后接续符合条件的子智能体 | 自动接续会继续消耗模型额度 |
| [Skill Manager](dsh-skill-manager/) | 查看 Skill 来源、适用范围，管理用户 Skill | 导入前先审阅内容 |
| [Default Reasoning Effort](dsh-default-reasoning-effort/) | 在模型设置中配置默认思考强度 | 可选档位取决于提供方 |
| [Session Delete](dsh-session-delete/) | 由本机所有者确认后删除会话和相关记录 | 真正删除，重要记录请先备份 |
| [Agents’ WebKit](awk-webkit/) | 网页搜索、内容提取和可选的浏览器脚本工具 | 需要构建，脚本默认关闭 |

## 安装

插件清单声明的 DSH 版本范围为 `^0.3.0-rc.2`。下载 [v0.1.0 源码](https://github.com/s772Au/DSH-Plugins/archive/refs/tags/v0.1.0.zip) 并解压到固定路径，或使用 Git 获取。

```sh
git clone https://github.com/s772Au/DSH-Plugins.git
cd DSH-Plugins
```

1. 前六个插件可直接安装。若需要 Agents’ WebKit，先按[构建步骤](awk-webkit/)编译。
2. 在 DSH 插件页选择 **Add plugin**，选表中对应的目录。该目录下应能直接看到 `package.json` 和 `cordis.patch.yml`。按需逐个添加，保留原路径。
3. 重启 DSH。例如安装 Recall 后，在新会话里要求模型使用 `recall` 列出最近三条会话，确认工具可见。首次使用建议在独立测试环境中操作。

**English quick start** · Clone the repository into a persistent location. In the DSH Plugins page, choose **Add plugin** and point it at an individual plugin directory. Restart DSH. The six `dsh-*` plugins need no build step. For AWK, run the commands below in the repository root first and keep the repository together.

## 开发与验证

使用 Node.js 24 和 npm。在仓库根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run build
npm test
```

检查覆盖七个 Host 模块、客户端语法、AWK 模拟请求、提取与导航策略，以及会话和 Skill 相关测试。真实桌面 UI、在线提供方和重启恢复仍需在自己的环境中验证。

欢迎针对单个插件提 Issue 或 PR，注明 DSH 版本、系统、复现步骤与预期。请勿粘贴会话原文、密钥或含私人路径的日志。参考[安全说明](SECURITY.md)。

## License

[MIT](LICENSE) · AWK includes the MIT-licensed runtime files of [Cosmokit](awk-webkit/vendor/node_modules/@deepseek-ai/cosmokit/LICENSE) and [Schemastery](awk-webkit/vendor/node_modules/@deepseek-ai/schemastery/LICENSE). Their original licenses apply. This community project is independent of DeepSeek.
