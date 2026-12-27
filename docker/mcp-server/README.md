# MCP Server Docker 部署

纯服务端镜像只运行 MCP Server，不含浏览器和扩展。宿主机需安装 Docker（含 Compose、Buildx）和 Bash。

## 首次启动

在源码根目录或 `page-agent-server-<version>.zip` 解压后的 `page-agent-server/` 目录执行：

```bash
test -f ./docker/mcp-server/.env || cp ./docker/mcp-server/.env.example ./docker/mcp-server/.env
```

在 `docker/mcp-server/.env` 中按需设置配对密码 `PAGE_AGENT_PAIRING_PASSWORD`（至少 12 个字符）和 HTTP 令牌 `PAGE_AGENT_HTTP_BEARER_TOKEN`。首次启动时，未填写的凭据会自动生成并显示在服务日志中。

```bash
./docker/mcp-server/build.sh
docker compose --env-file ./docker/mcp-server/.env -f ./docker/mcp-server/compose.yaml \
  up -d --no-build
```

| 地址 | 用途 |
| --- | --- |
| `http://localhost:9998/mcp` | HTTP MCP |
| `http://localhost:9998/config` | 服务端配置页，使用 HTTP Bearer 令牌 |
| `ws://localhost:9999` | 浏览器扩展连接 |

查看首次生成的凭据：

```bash
docker compose --env-file ./docker/mcp-server/.env -f ./docker/mcp-server/compose.yaml logs page-agent
```

## 更新与迁移

保留 `docker/mcp-server/.env` 和项目根目录的 `data/`。本地更新时重新构建，在启动命令后加 `--force-recreate`。每个实例使用独立的 `data/`。

从旧版 `docker/compose.server.yaml` 迁移时，将服务端配置迁入 `docker/mcp-server/.env`，保留原 `data/` 与 Compose 项目名；默认项目名和服务名为 `page-agent`。

## 构建参数

`./docker/mcp-server/build.sh` 依次构建 `page-agent-base:latest` 和 `page-agent-server:latest`。带浏览器镜像以服务端镜像为基础。

| 参数 | 行为 |
| --- | --- |
| `mcp-server /path/to/project` | 指定源码或服务端包的根目录，默认使用脚本所在项目 |
| `base` | 只构建基础镜像，不接受项目目录参数 |
| `--platform linux/amd64` 或 `--amd64` | 只构建 amd64。省略时使用 `DOCKER_DEFAULT_PLATFORM`，未设置则用当前 Docker 平台 |
| `--platform linux/amd64,linux/arm64` | 构建两个平台，共用同一标签 |
| `--push 仓库地址:标签` | 推送所选平台；省略时仅加载到本地镜像库 |
| `--base-image IMAGE` | 指定基础镜像名，优先于 `PAGE_AGENT_BASE_IMAGE` |

`--platform`、`--push`、`--base-image` 可用空格或 `=` 传值。构建脚本读取 shell 环境和代理变量，不加载 `.env`。自定义 `PAGE_AGENT_BASE_IMAGE`、`PAGE_AGENT_SERVER_IMAGE` 时，构建前 `export` 与 `.env` 相同的值。

本地多平台构建需要 containerd 镜像存储。跨架构构建需对应平台的构建节点或模拟支持；在 Apple Silicon Mac 上用 OrbStack 构建 amd64 时启用 Rosetta。仅运行 amd64 镜像时，给 Compose 命令设置 `DOCKER_DEFAULT_PLATFORM=linux/amd64`。

## 本地运行与推送到服务器

本机运行按[首次启动](#首次启动)操作，无需推送。跨主机部署可通过仓库或离线文件传输镜像。

### 发布到仓库

使用支持目标平台的 Buildx builder。没有合适的 builder 时，可先执行 `docker buildx create --name page-agent-multi --driver docker-container --use`。

将仓库、命名空间和标签换成实际值。以下示例同时发布 amd64 和 arm64；只发布 x86_64 时改用 `--platform linux/amd64`：

```bash
docker login registry.example.com
./docker/mcp-server/build.sh --platform linux/amd64,linux/arm64 \
  --push registry.example.com/team/page-agent-server:2026.11.30
```

`--push` 指定最终镜像名。脚本先推送同仓库、同标签的基础镜像，再从仓库读取它构建服务端，两者都需推送权限。基础镜像名默认将末尾的 `-server` 换为 `-base`，没有该后缀则追加 `-base`。只构建 `base` 时，`--push` 直接指定基础镜像名。

### 拉取并启动

`--push` 不保证镜像已加载到本地。运行时只需拉取服务端镜像，Docker 自动选择匹配的平台。在目标主机的 `docker/mcp-server/.env` 中设置：

```dotenv
PAGE_AGENT_SERVER_IMAGE='registry.example.com/team/page-agent-server:2026.11.30'
```

在项目根目录执行（私有仓库需先登录）：

```bash
docker login registry.example.com
docker compose --env-file ./docker/mcp-server/.env -f ./docker/mcp-server/compose.yaml pull
docker compose --env-file ./docker/mcp-server/.env -f ./docker/mcp-server/compose.yaml \
  up -d --no-build --force-recreate
```

更新时修改 `.env` 中的标签，重复拉取和启动。

### 离线部署

按目标平台在本地构建并导出，例如：

```bash
./docker/mcp-server/build.sh --platform linux/amd64
mkdir -p dist
docker save --output dist/page-agent-server-amd64.tar page-agent-server:latest
```

将文件复制到目标机器，执行 `docker load --input dist/page-agent-server-amd64.tar`。在 `.env` 中使用导入的镜像名，直接执行[启动命令](#首次启动)，无需构建或拉取。

## HTTP MCP 客户端

在 `/config → 连接配置 → HTTP MCP 客户端` 添加远端 Streamable HTTP 地址，按需填写令牌或自定义 Header，再选择可使用该连接的扩展。页面配置与凭据保存在 `data/http-mcp-clients.json`，请限制该文件和备份的访问权限。

也可在 `.env` 设置 `PAGE_AGENT_HTTP_MCP_SERVERS_FILE=/data/page-agent/http-mcp-servers.json`，将清单保存到宿主机 `data/http-mcp-servers.json` 后重新创建容器。内置连接参数由清单管理，扩展授权可在配置页单独保存。

## 内置目录

`/app` 挂载项目根目录，包含 `docker/mcp-server/.env` 和 `data/`。HTTP 操作者对 `/app` 固定拥有全部权限，扩展默认无权限。Bash 以 root 运行，所选目录仅决定命令的启动位置。

先将所需目录挂载到容器，例如 `/data/service`。在 `.env` 设置 `PAGE_AGENT_DIRECTORIES_FILE=/data/page-agent/directories.json`，清单放在宿主机 `data/directories.json`：

```json
{
  "version": 1,
  "directories": [
    {
      "id": "service-data", "alias": "服务数据", "path": "/data/service",
      "grants": [
        { "clientId": "http:operator", "permissions": { "read": true, "write": true, "execute": true } }
      ]
    }
  ]
}
```

省略 `grants` 时默认授予 HTTP 操作者全部权限，`[]` 表示无预设授权。修改清单后重启服务；修改 `.env` 或挂载后重新创建容器。

在 `/config → 连接配置 → 目录管理` 为清单未指定的扩展授权。内置目录的路径、别名和预设权限只读；只有页面添加的目录可在页面修改或删除。
