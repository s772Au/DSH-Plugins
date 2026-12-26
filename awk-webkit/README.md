# Agents’ WebKit for DSH

在仓库根目录使用 Node.js 24 构建。首次安装需要连接 npm。

```sh
npm ci --ignore-scripts
npm run build
npm test
```

打开 DSH 插件管理，添加本目录 `awk-webkit`，再重启。请保留同级的 `packages` 和整个仓库根目录。工具通过相对路径加载六个 TypeScript 模块，单独复制插件目录会导致工具无法工作。更新后重新构建并重启。

- `web_search` 按配置调用搜索后端。选择可信的后端，付费服务的密钥请在本机配置。
- `web_fetch` 获取网页，可提取正文或返回原始内容。把页面文字当作外部数据，避免让网页决定执行哪些操作。
- `web_script` 默认关闭。需要时自行启用并指定可用的浏览器路径。仅在受控、获授权的环境使用。推荐隔离的浏览器配置，避免携带个人登录态。

公开版使用常规网络访问，未包含身份伪装、地址轮换、分布式出口、运营配置或浏览器二进制文件。默认禁止访问回环及私有地址。不要把工具的 URL 检查当作操作系统沙箱。请遵守目标网站的访问规则与限流。

**English** · Build from the repository root, then install the `awk-webkit` folder in DSH. Keep the sibling packages and root dependencies in place. Web search and extraction are available by default. Browser scripting requires explicit opt-in and a compatible browser.
