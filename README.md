# Page Agent

**从对话到可复用的产出。**

用自然语言操作网页，把重复任务保存为流程，把常用需求做成自己的工具应用。

版本 `1.4.1` · Chrome／Edge 等 Chromium `116+` 浏览器 · [Apache 2.0](LICENSE)

[安装与上手](#安装与上手) · [已实现功能](#已实现功能) · [内置应用](#内置应用) · [MCP Server](#可选-mcp-server) · [打包](#打包) · [文档导航](#文档导航)

## 演示

从 [Books to Scrape](https://books.toscrape.com/) 采集 11 本书的书名、价格和库存，保存为可重复运行的 Flow，再通过对话生成支持搜索、排序和收藏的「旅行书架」应用。演示还包含浏览器侧栏、应用管理和内置 Developer Utils 工具。

![Page Agent 演示](assets/readme-demo/page-agent-demo.gif)

## 已实现功能

- ✅ **网页自动化**：对话读取、点击、填表、提取数据，支持截图、操作录制和结果检查。
- ✅ **长对话**：助手可按需卸载、摘要和查回话题明细；对话中可查看每次模型请求的用量和缓存命中率。
- ✅ **流程复用**：Flow、流程组和脚本，支持条件、循环、数据处理及模型／助手节点。
- ✅ **生成应用**：对话创建和修改，预览后发布；支持独立数据存储、流程调用、导入导出。
- ✅ **自动运行**：定时执行流程、流程组或对话；流程和流程组也可按 URL 触发。
- ✅ **运行报告**：查看节点结果与错误日志，导出 HTML／JSON 报告和失败 CSV。
- ✅ **模型与助手**：兼容 OpenAI Chat／Responses、Anthropic Messages，提供八类助手模板及知识库、Skill。
- ✅ **工具联动**：对话、应用、流程和脚本共用内置工具，还可接入外部 HTTP MCP 工具。
- ✅ **本地与桌面**：连接 MCP Server 后读写文件、执行 Bash、操作鼠标键盘、截图和定位图片。
- ✅ **邮件通知**：流程结束提醒、邮件节点发送，支持模板和附件，需连接 MCP Server。
- ✅ **日常管理**：应用收藏与排序、配置备份；HTTP／HTTPS／SOCKS 代理及域名匹配、绕过规则。

## 内置应用

| 应用 | 用途 |
| --- | --- |
| [开发者工具箱](builtin-apps/developer-tools/README.md) | 编解码、加密校验、JSON、正则、Cron、二维码、Docker → Compose 和只读插件工具，支持复制流程节点 |
| [Developer Utils](builtin-apps/developer-utils/README.md) | 47 个工具入口，包括格式转换、JWT 调试、证书解码、cURL 转代码和 Markdown／HTML 预览 |
| [GitLab 批量操作](builtin-apps/gitlab-tools/README.md) | 多分支 Cherry-pick、批量创建 MR；支持浏览器登录态或访问令牌，逐分支显示结果 |

在配置中心「应用」中打开。内置工具无需配置模型，插件工具按需连接已授权的服务端，GitLab 工具需连接自己的站点。需要定制时选「复制后修改」，再用「对话调整」修改。

## 安装与上手

使用扩展无需安装 Node.js，对话功能需配置模型服务。

1. 从 [GitHub Releases](https://github.com/openpageagent/pageagent/releases) 下载 `page-agent-extension-<version>.zip` 并解压。
2. 打开 `chrome://extensions` 或 `edge://extensions`，启用开发者模式。
3. 点击“加载已解压的扩展程序”，选择含 `manifest.json` 的 `page-agent-extension/` 目录。
4. 点击扩展图标，选择「配置项 → 模型配置」，填写地址、模型、API Key 和协议。
5. 打开目标网页，在扩展菜单中选择「打开对话」或按 `Alt+Shift+C` 聚焦网页内对话输入框，也可从侧边栏运行助手。

侧边栏快捷键：`Alt+Shift+,` 打开，`Alt+Shift+.` 关闭（macOS：`⌥⇧,` / `⌥⇧.`），分别使用键帽带 `<` / `>` 的逗号键和句号键，可在浏览器扩展快捷键设置中修改。

先试一句：“读取当前页面的商品信息，整理成表格。”完成后可继续：“把这个任务保存为 Flow。”

源码安装可直接加载仓库根目录。升级、迁移及截图模型配置见[安装说明](docs/Page-Agent-00-安装与打包.md)。

## 定时运行与邮件通知

定时支持间隔、每天多个时刻、指定日期和 Cron，可按工作日或节假日批量选日。使用浏览器本地时区，**浏览器需保持运行**；错过超过 5 分钟的固定时刻不补跑。

邮件账号在服务端配置，扩展「连接配置 → 邮件服务器连接」选择发送连接与账号，再开启 Flow 结束通知或添加邮件节点。见[邮件配置](docs/Page-Agent-12-邮件通知.md)。

## 可选 MCP Server

操作文件和桌面、执行 Bash、发送邮件或从外部客户端调用扩展时需连接 MCP Server。普通页面任务和扩展[直连 HTTP MCP 工具](docs/Page-Agent-05-知识系统.md#mcp-知识)无需此服务。

可连接多台服务端，本地操作发生在 **MCP Server 所在机器**。服务端 ZIP 自带 Windows 和 macOS（x64、arm64）桌面依赖，无需另装 npm 包，仍需系统授权。Linux 的桌面操作仅限通过 scrot 截取 X11 桌面。

服务端支持飞书、钉钉、QQ、企业微信、企业微信智能机器人及邮件账号，可在 `/config` 使用 HTTP Bearer 令牌独立配置，无需连接扩展。见[平台消息插件](docs/Page-Agent-15-平台消息插件.md)。

在服务端 `/config → 连接配置` 可接入多个 [HTTP MCP 客户端](docs/Page-Agent-11-MCP服务.md#http-mcp-客户端与内置配置)，无需浏览器在线即可查询和调用远端工具。[ACP 客户端](docs/Page-Agent-11-MCP服务.md#acp-接入)可通过 stdio 桥接与已配对扩展中的助手连续对话。

PostgreSQL、MySQL、Jira、Confluence、Jenkins、Redis、GitLab、SSH、S3 均为可选研发工具，在 `/config → 研发工具 → 添加连接` 中统一配置，支持多个连接和独立写入授权。凭据配置一次，现有 MCP、助手、脚本和流程共用；浏览器按需启用对应插件。配置与调用方式见[研发工具](docs/Page-Agent-16-研发工具.md)。

### 启动与配对

需要 Node.js ≥22.16.0。下载 `page-agent-server-<version>.zip`，在解压后的 `page-agent-server/` 目录运行：

```bash
node mcp-server/page-agent-mcp-server.cjs
```

从源码启动，在仓库根目录执行：

```bash
npm --prefix mcp-server install
node mcp-server/index.js
```

首次启动显示配对密码。在扩展「连接配置」填写 `ws://127.0.0.1:9999`，配对并启用。升级时请同时更新扩展与服务端，在服务端[重新配置目录授权](docs/Page-Agent-11-MCP服务.md#目录与授权)。

服务端名称默认取 hostname，可用 `--server-name "开发机"` 或环境变量 `PAGE_AGENT_SERVER_NAME` 指定。MCP 连接日志标题同时显示客户端和服务端的名称、ID。

认证、审计和服务端状态统一保存在启动工作目录下的 `./data/`，可用 `--state-dir <目录>` 指定；`--password <至少12位密码>` 重置密码并撤销已有配对。Bash 按服务端进程权限执行。

### Docker Compose 部署

在源码或对应 ZIP 的解压根目录执行。运行数据保存在各自项目的 `data/` 中。

- [纯服务端](docker/mcp-server/README.md)：执行 `./docker/mcp-server/build.sh`，用 `docker/mcp-server/.env` 和 `docker/mcp-server/compose.yaml` 启动。
- [带浏览器](docker/README.md)：先构建服务端镜像，再执行 `./docker/build.sh`。在 `docker/.env` 填写首次配对密码（至少 12 个字符）。

启动带浏览器的容器：

```bash
docker compose --env-file ./docker/.env -f ./docker/compose.yaml \
  up -d --no-build --force-recreate
```

通过 `https://localhost:10000/` 查看浏览器。在 `docker/.env` 设置 `PAGE_AGENT_BROWSER_ENABLED='false'` 可仅运行 MCP Server。配置迁移见[备份与同步](docker/README.md#备份与同步)。

### 连接外部 MCP 客户端

使用 Streamable HTTP：`http://127.0.0.1:9998/mcp`，通过 Bearer 凭据认证。可通过 `PAGE_AGENT_HTTP_BEARER_TOKEN` 指定；未配置且没有已保存的令牌时，启动自动生成并显示，后续启动复用。

`/local` 直接访问服务端本地能力，无需扩展。目录权限在服务端 `/config → 连接配置 → 目录管理` 按客户端配置，扩展只读显示。

用 `GET /clients` 发现客户端。通过 `/clients/{clientId}/arp` 调用已授权的扩展资源，通过 `/clients/{clientId}/tools` 查询 HTTP MCP 工具。扩展也可调用同一服务端的其他客户端，服务端拒绝自调用。详见[客户端通信](docs/Page-Agent-11-MCP服务.md#客户端通信)。

## 打包

需要 Node.js ≥22.16.0 和 npm。以下命令在仓库根目录执行，依赖未变化可跳过安装。

### 扩展与服务端发布包

另需 Bash、`rsync` 和 `zip`。

```bash
npm install
npm --prefix mcp-server ci --include=optional --ignore-scripts
./page-agent-build.sh
```

产物：

```text
dist/page-agent-extension-<version>/
dist/page-agent-extension-<version>.zip
dist/page-agent-server-<version>/
dist/page-agent-server-<version>.zip
```

单独打包扩展或服务端时，分别执行 `./page-agent-extension-build.sh` 或 `./page-agent-server-build.sh`。`--no-minify` 仅保留扩展 JS／CSS 原格式。包内文件和压缩规则见[打包说明](docs/Page-Agent-02-发布包与代码压缩.md)。

### 独立打包 MCP Server

```bash
npm --prefix mcp-server ci --include=optional --ignore-scripts
npm --prefix mcp-server run build:single
```

`mcp-server/dist/` 包含服务入口 `page-agent-mcp-server.cjs`、桌面依赖 `node_modules/` 和供 [ACP 客户端](docs/Page-Agent-11-MCP服务.md#acp-接入)连接的 `page-agent-acp-bridge.cjs`。部署桌面功能时请保留入口旁的 `node_modules/`。

```bash
node mcp-server/dist/page-agent-mcp-server.cjs
```

## 文档导航

| 想了解什么 | 文档 |
| --- | --- |
| 安装、升级、迁移与打包 | [安装与打包](docs/Page-Agent-00-安装与打包.md) · [发布包与代码压缩](docs/Page-Agent-02-发布包与代码压缩.md) |
| 对话、助手与流程 | [对话入口与页面绑定](docs/Page-Agent-03-对话入口与页面绑定.md) · [内置助手](docs/Page-Agent-04-内置助手.md) · [提示词与 Flow 节点](docs/Page-Agent-06-提示词与Flow节点.md) |
| 模型、知识与 Skill | [模型服务兼容性](docs/Page-Agent-08-模型服务兼容性.md) · [知识系统](docs/Page-Agent-05-知识系统.md) · [提示词缓存](docs/Page-Agent-07-提示词缓存.md) |
| 创建、使用和分享应用 | [应用说明](docs/Page-Agent-13-应用.md) |
| 插件管理与平台消息接入 | [内置能力插件](docs/Page-Agent-14-内置能力插件.md) · [平台消息插件](docs/Page-Agent-15-平台消息插件.md) |
| 本地操作、外部接入与通知 | [MCP 服务](docs/Page-Agent-11-MCP服务.md) · [邮件通知](docs/Page-Agent-12-邮件通知.md) |
| 通过 ACP v1（stdio）调用 Page Agent | [ACP 接入](docs/Page-Agent-11-MCP服务.md#acp-接入) |
| 工具调用与资源接口 | [ARP 工具调用](docs/Page-Agent-09-ARP工具调用.md) · [ARP 协议](docs/Page-Agent-10-ARP协议.md) |
| 反馈问题与参与贡献 | [贡献与问题反馈](docs/Page-Agent-01-贡献与问题反馈.md) |

## 权限与数据

配置与应用数据保存在本机浏览器；模型请求发送到你配置的服务，内容不会自动脱敏。应用与 MCP 本地操作需按用途授权。

扩展备份不含模型凭据、MCP 配对凭据或 SMTP 密码。选中「HTTP MCP 服务器」时会导出 Bearer 令牌和自定义 Header 原值，请妥善保管。服务端账号与消息需单独备份状态目录。见[迁移说明](docs/Page-Agent-00-安装与打包.md#升级与迁移)。

## 致谢

感谢 [Linux.do](https://linux.do/) 社区以及各位佬友的经验分享。

## 许可与协作

项目使用 Apache 2.0，第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，使用前请阅读[免责声明](DISCLAIMER.md)。

个人项目，业余维护；代码与文档由 AI 工具生成和维护，不提供商业服务或即时响应承诺。唯一公开联系方式：`harrylee@linux.do`。

反馈与贡献请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，提交使用 [PR 模板](.github/pull_request_template.md)；安全问题按 [SECURITY.md](SECURITY.md) 报告。
