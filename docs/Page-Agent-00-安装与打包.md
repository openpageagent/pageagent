# Page Agent 安装与打包

扩展支持下载 Release ZIP 后解压加载，也支持直接加载源码目录。

## 直接安装

环境要求：Chromium 116 或更高版本（Chrome、Edge 等）以及 Manifest V3 支持。

1. 打开 [GitHub Releases](https://github.com/openpageagent/pageagent/releases)，在对应版本的 Assets 中下载 `page-agent-extension-<version>.zip` 并解压。
2. 打开 `chrome://extensions` 或 `edge://extensions`。
3. 开启“开发者模式”。
4. 选择“加载已解压的扩展程序”，指定解压后的 `page-agent-extension/` 目录，该目录应直接包含 `manifest.json`。
5. 点击扩展图标，在菜单中选择「侧边栏」，或按 `Alt+Shift+,`（macOS：`⌥⇧,`）打开侧边栏，再进入配置中心填写模型服务。按 `Alt+Shift+.`（macOS：`⌥⇧.`）关闭侧边栏，分别使用键帽带 `<` / `>` 的逗号键和句号键。

在允许扩展运行的网页上，选择「打开对话」或按 `Alt+Shift+C`（macOS：`⌥⇧C`）即可输入消息。流程运行时，侧边栏默认打开「流程」页签。

在扩展菜单查看实际快捷键，在 `chrome://extensions/shortcuts` 或 `edge://extensions/shortcuts` 修改。

加载源码时，克隆仓库并选择仓库根目录作为扩展目录。

模型服务配置保存在当前浏览器的 `chrome.storage.local` 中。
使用对话前需在配置中心设置至少一个模型服务。

应用源码和业务数据保存在 IndexedDB 中。

## 升级与迁移

配置中心的「最新版本」页支持手动更新已解压安装的扩展，自动下载 GitHub Release 发布包并校验、解压，仅写入新增或内容有变化的文件。

首次更新需选择当前加载的扩展目录（直接包含 `manifest.json`）并授权写入，后续复用已记住的目录；授权失效时需重新授权。

更新期间保持配置页打开，完成后点击「重新加载扩展」并确认后生效。重新加载会中断当前运行的任务，浏览器本地配置保留。

也可通过 MCP Server 的客户端 ARP 查询版本并更新扩展，见 [扩展版本与更新](Page-Agent-11-MCP服务.md#扩展版本与更新)。

使用 MCP Server 时，下载同版本的[服务端包](#独立部署-mcp-server)并保留状态目录。在扩展「连接配置」更新「服务端解压目录」，到服务端[按客户端重新授权目录](./Page-Agent-11-MCP服务.md#目录与授权)。

迁移到另一台设备前，在配置中心导出备份 JSON；新设备加载扩展后导入恢复，并重新配置模型凭据。

- 备份不含模型凭据、MCP 配对凭据和内置 GitLab 工具的访问令牌。导入连接后需重新配对。
- 选中「HTTP MCP 服务器」会导出令牌和请求头原值，请妥善保管备份。
- 「邮件通知」仅备份开关、连接和账号引用，需[单独备份服务端账号](./Page-Agent-12-邮件通知.md#配置备份与恢复)。

## 生成 ZIP

打包需要 Node.js 22.16.0 或更高版本、npm、Bash、rsync 和 zip。在仓库根目录安装依赖并打包：

```bash
npm install
npm --prefix mcp-server ci --include=optional --ignore-scripts
./page-agent-build.sh
```

默认在 `dist/` 生成两个 ZIP 及同名目录。单独打包时只需安装对应依赖：

- 扩展：安装根目录依赖，运行 `./page-agent-extension-build.sh`。
- 服务端：安装 `mcp-server` 依赖，运行 `./page-agent-server-build.sh`。

保留扩展 JS 和 CSS 原格式（扩展 ZIP 加 `-no-minify` 后缀）：

```bash
./page-agent-build.sh --no-minify
```

自定义扩展 ZIP 路径：

```bash
./page-agent-build.sh --zip dist/page-agent-extension-custom.zip
```

指定服务端 ZIP 路径请用 `./page-agent-server-build.sh --zip <path>`。文件名与解压目录见[发布包与代码压缩](./Page-Agent-02-发布包与代码压缩.md#产物)。

## 独立打包 MCP Server

需要 Node.js 22.16.0 或更高版本。在仓库根目录安装依赖并打包：

```bash
npm --prefix mcp-server ci --include=optional --ignore-scripts
npm --prefix mcp-server run build:single
```

服务入口、ACP 桥接和桌面依赖位于 `mcp-server/dist/`。在仓库根目录启动：

```bash
node mcp-server/dist/page-agent-mcp-server.cjs
```

## 独立部署 MCP Server

安装 Node.js 22.16.0 或更高版本，完整解压 `page-agent-server-<version>.zip`，在 `page-agent-server/` 下运行：

```bash
node mcp-server/page-agent-mcp-server.cjs
```

自行打包时，将整个 `mcp-server/dist/` 复制为部署目录下的 `mcp-server/`。保留 `node_modules/` 即可使用随包的[桌面依赖](./Page-Agent-11-MCP服务.md#桌面操作)，无需另装 npm 包。

单文件包含 Koishi 核心、内置平台适配器及独立配置页，无需额外安装这些依赖或复制页面文件。账号配置见[平台消息插件](./Page-Agent-15-平台消息插件.md)。

## 可选的 MCP Server

外部 MCP 客户端、本地文件、命令、桌面操作和邮件通知需要连接 MCP Server；普通页面对话和 Flow 不依赖该服务。

服务端需要 Node.js 22.16.0 或更高版本。在项目根目录启动源码：

```bash
npm --prefix ./mcp-server install
node mcp-server/index.js
```

使用 ZIP 时见[独立部署 MCP Server](#独立部署-mcp-server)。

首次启动自动生成并显示配对密码，后续启动复用已有密码。认证、审计和服务端状态默认统一保存在启动工作目录下的 `./data/`，可用 `--state-dir <目录>` 指定。旧版状态保存在工作目录根部时，按 [状态迁移说明](./Page-Agent-11-MCP服务.md#服务端认证状态迁移)迁移后启动。`--password <密码>` 用于设置或重置密码，并撤销已有配对；密码至少 12 个字符。

默认监听：

| 通道 | 地址 | 用途 |
| --- | --- | --- |
| WebSocket | `127.0.0.1:9999` | MCP Server 与扩展通信 |
| HTTP | `127.0.0.1:9998` | Streamable HTTP MCP、扩展连接列表和健康检查 |

扩展使用 WebSocket 配对连接；外部 MCP 客户端使用 Streamable HTTP 和 Bearer 令牌。HTTP 令牌可通过 `PAGE_AGENT_HTTP_BEARER_TOKEN` 设置，未配置时复用已有令牌，没有则自动生成并仅显示一次。
端口可通过 `--ws-port`、`--http-port` 或环境变量 `WS_PORT`、`HTTP_PORT` 修改。

服务能力、授权和调用范围见 [MCP 服务](./Page-Agent-11-MCP服务.md)。

## 模型服务

在配置中心「模型配置」中填写：

- Base URL（例如 `https://api.example.com/v1` 或本地 Ollama 地址）；
- 模型名称，可另填视觉模型和[摘要模型及预算](./Page-Agent-08-模型服务兼容性.md#对话摘要的窗口与输出)；
- API Key；
- 协议：OpenAI Chat Completions、OpenAI Responses 或 Claude Anthropic Messages；
- 请求超时、上下文长度和思考级别等可选参数。

扩展只向配置的地址发起模型请求，不会替用户脱敏页面内容、录制内容或 URL 参数。

## 常见问题

- **提示缺少 `manifest.json`**：加载目录选错，应选择包含该文件的目录。
- **更新后页面仍使用旧代码**：在扩展管理页刷新扩展，并刷新目标网页。
- **HTTP API 提示扩展未连接**：确认 MCP Server 正在运行，且配置页已启用 WebSocket 连接。
