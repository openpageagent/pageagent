# Page Agent 发布包与代码压缩

扩展与 MCP Server 分别发布为 ZIP。打包命令和自定义路径见[生成 ZIP](./Page-Agent-00-安装与打包.md#生成-zip)。

## 产物

| 版本来源 | 默认 ZIP 路径 | 解压后的顶层目录 |
| --- | --- | --- |
| `manifest.json` | `dist/page-agent-extension-<version>.zip` | `page-agent-extension/` |
| `mcp-server/package.json` | `dist/page-agent-server-<version>.zip` | `page-agent-server/` |

## 打包内容

- **扩展包**：加载含 `manifest.json` 的目录。包内有内置资源、第三方运行时和 `docker/` 浏览器部署文件，不含服务端。
- **服务端包**：`mcp-server/` 下有服务入口 `page-agent-mcp-server.cjs`、桥接 `page-agent-acp-bridge.cjs` 和桌面依赖 `node_modules/`。请保留其中的 `robotjs` 预编译模块和 `node-gyp-build` 加载器。服务端部署文件在 `docker/mcp-server/`。

两包各附许可证。[Docker 部署](../docker/README.md)时先构建服务端镜像，再按需构建浏览器镜像。

`docs/`、测试目录、Git 元数据、开发依赖、项目根目录的 `package.json` 和锁文件不进入发布包。

## 压缩行为

扩展 JavaScript 使用 Terser 压缩，CSS 使用 clean-css。压缩删除空白和注释、简化代码，未启用变量名混淆，保留：

- 文件名、目录结构和脚本引用路径；
- 全局导出名、对象属性名和消息字段；
- Flow schema、ARP 路径和配置字段。

内置应用、内置 Skill 和应用默认主题保留可读源码；部分第三方运行时不重复压缩。

`--no-minify` 仅保留扩展 JS/CSS 原格式，服务端仍由 esbuild 压缩。
