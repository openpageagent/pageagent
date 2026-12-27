# Docker 部署、更新与备份

只运行 MCP Server 时可用[纯服务端镜像](#纯服务端镜像)。需要操作网页时，使用[带浏览器镜像](#带浏览器镜像首次启动)，通过 Selkies 访问 Chromium 和 Page Agent 扩展。

宿主机需安装 Docker（含 Compose、Buildx）和 Bash，无需安装 Node.js。容器以 root 运行，默认使用 `zh_CN.UTF-8` 和 `Asia/Shanghai` 时区。修改 `.env` 中的 `TZ` 后重新创建容器。Chromium 界面和首选网页语言为简体中文。

**所有命令在项目根目录执行。** 源码包含两套构建文件；Release 分别在 `page-agent-server/` 和 `page-agent-extension/` 目录操作。

| 内容 | 位置 |
| --- | --- |
| 扩展环境配置 | `docker/.env` |
| 服务端环境配置 | `docker/mcp-server/.env` |
| 带浏览器容器配置 | `docker/compose.yaml` |
| 纯服务端容器配置 | `docker/mcp-server/compose.yaml` |
| 运行数据 | `data/` |

## 纯服务端镜像

在服务端包或源码根目录，首次将 `docker/mcp-server/.env.example` 复制为 `docker/mcp-server/.env`。未填写的配对密码与 HTTP 令牌在首次启动时生成，见服务日志。

```bash
./docker/mcp-server/build.sh

docker compose --env-file ./docker/mcp-server/.env -f ./docker/mcp-server/compose.yaml \
  up -d --no-build --force-recreate
```

HTTP 端口 `9998` 提供 `/mcp` 和 `/config`，WebSocket 端口 `9999` 供扩展连接；不提供浏览器入口 `10000`。迁移时保留 `data/` 与 Compose 项目名，详见服务端包中的 `docker/mcp-server/README.md`。

## 带浏览器镜像首次启动

### 1. 准备配置

仅在没有 `docker/.env` 时复制：

```bash
cp ./docker/.env.example ./docker/.env
```

编辑 `docker/.env`，填写 `PAGE_AGENT_PAIRING_PASSWORD`，至少 12 个字符。

### 2. 构建镜像

先在源码或服务端包根目录构建父镜像：

```bash
./docker/mcp-server/build.sh
```

再在源码或扩展包根目录构建浏览器与扩展层：

```bash
./docker/build.sh all
```

### 3. 启动容器

```bash
docker compose --env-file ./docker/.env -f ./docker/compose.yaml \
  up -d --no-build
```

打开 **<https://localhost:10000/>** 查看浏览器。

- 首次访问需信任自动生成的自签名证书。
- 扩展自动配对容器内的 MCP Server。
- 已保存认证和浏览器配对数据时，重启无需再次提供密码。

平台消息账号可在 `http://localhost:9998/config` 使用 HTTP Bearer 令牌独立配置，与 `/mcp` 共用端口。见[独立配置页](../docs/Page-Agent-11-MCP服务.md#独立配置页)。

## 日常更新

保留 `docker/.env` 和 `data/`，扩展与服务端使用同一版本。若服务端也有更新，先构建服务端镜像。更新带浏览器镜像并重新创建容器：

```bash
./docker/build.sh page-agent

docker compose --env-file ./docker/.env -f ./docker/compose.yaml \
  up -d --no-build --force-recreate
```

容器从镜像加载代码，仅修改挂载目录不会更新代码。

### 依赖也发生变化时

| 修改了什么 | 构建命令 |
| --- | --- |
| 扩展或浏览器依赖 | `./docker/build.sh page-agent` |
| MCP Server 或基础镜像 | `./docker/mcp-server/build.sh`；带浏览器部署再执行 `./docker/build.sh` |
| 环境变量 | 无需构建，重新创建容器 |

### 指定构建平台与发布多架构镜像

两套脚本都接受以下参数，可用空格或 `=` 传值。构建带浏览器镜像前，确保服务端镜像包含目标平台。

| 参数 | 行为 |
| --- | --- |
| 不传 `--platform` | 使用 `DOCKER_DEFAULT_PLATFORM`，未设置时使用当前 Docker 平台 |
| `--platform linux/amd64` | 只构建 amd64 |
| `--platform linux/amd64,linux/arm64` | 构建两个平台，共用同一标签 |
| `--push 仓库地址:标签` | 推送所选平台，须指定标签；省略时只在本地构建 |

本地多平台构建需启用 containerd 镜像存储。跨架构构建需对应平台的构建节点或模拟支持；在 Apple Silicon Mac 上用 OrbStack 构建 amd64 时启用 Rosetta。

发布时使用支持目标平台的 Buildx builder，先登录仓库。替换示例中的仓库、命名空间和标签，分别在服务端和扩展的项目根目录执行：

```bash
./docker/mcp-server/build.sh --platform linux/amd64,linux/arm64 \
  --push registry.example.com/team/page-agent-server:2026.11.30

export PAGE_AGENT_SERVER_IMAGE=registry.example.com/team/page-agent-server:2026.11.30
./docker/build.sh --platform linux/amd64,linux/arm64 \
  --push registry.example.com/team/page-agent:2026.11.30
```

两套脚本都先推送中间镜像，再从仓库读取它构建最终镜像，均需相应的读写权限。中间镜像沿用同一仓库和标签：服务端将名称末尾的 `-server` 改为 `-base`（没有则追加 `-base`），浏览器镜像追加 `-runtime`。可分别用 `PAGE_AGENT_BASE_IMAGE` 和 `PAGE_AGENT_RUNTIME_IMAGE` 指定。

`--push` 不保证镜像已加载到本地。运行前先拉取最终镜像，Docker 自动选择匹配的平台。在 Mac 上运行单独构建的 amd64 镜像时，为 Compose 设置 `DOCKER_DEFAULT_PLATFORM=linux/amd64`。

离线部署时，在构建机导出目标平台的本地镜像：

```bash
mkdir -p dist
docker save --output dist/page-agent.tar page-agent:latest
```

将文件复制到目标机器，执行 `docker load --input dist/page-agent.tar`。在 `docker/.env` 中填写导入的镜像名，按[启动容器](#3-启动容器)操作，无需构建或拉取。

## 常用操作

**查看日志：**

```bash
docker compose --env-file ./docker/.env -f ./docker/compose.yaml \
  logs --tail=100 page-agent
```

**仅重启现有容器：**

```bash
docker compose --env-file ./docker/.env -f ./docker/compose.yaml restart
```

**停止并移除容器：** 保留 `data/` 中的数据。

```bash
docker compose --env-file ./docker/.env -f ./docker/compose.yaml down
```

`restart` 仅重启原容器；应用新镜像或环境变量时，使用[日常更新](#日常更新)中的 `up --force-recreate` 命令。

## 修改配置

变量用途、默认值和示例见 [`docker/.env.example`](.env.example)。

### 启用可选环境变量

在 `docker/.env` 中启用所需变量后，按[常用操作](#常用操作)重新创建容器，无需构建镜像。

命令行 `--env-file` 用于 Compose 插值，服务级 `env_file` 将变量传入容器；两者均读取 `docker/.env`，无需逐项添加 `environment` 映射。

### 浏览器代理

在 `docker/.env` 中设置浏览器代理，或在 Compose 服务的 `environment` 中配置同名变量，后者优先。例如，使用宿主机的 SOCKS5 代理：

```yaml
services:
  page-agent:
    environment:
      PAGE_AGENT_BROWSER_PROXY: "socks5://host.docker.internal:18880"
      PAGE_AGENT_BROWSER_PROXY_BYPASS: "localhost,127.0.0.1,host.docker.internal"
```

也可只在 `docker/.env` 中配置，例如使用 HTTP 代理：

```dotenv
PAGE_AGENT_BROWSER_PROXY=http://host.docker.internal:18880
PAGE_AGENT_BROWSER_PROXY_BYPASS=localhost,127.0.0.1,host.docker.internal
```

宿主机代理需允许容器访问，端口须与协议匹配。容器内的 `127.0.0.1` 不指向宿主机。Linux 上若无法解析 `host.docker.internal`，可在服务下添加 `extra_hosts: ["host.docker.internal:host-gateway"]`。

| 变量 | 填写规则 |
| --- | --- |
| `PAGE_AGENT_BROWSER_PROXY` | 使用 `http://`（默认）、`https://`、`socks4://` 或 `socks5://`。端口必填（1–65535），地址中不能含认证信息 |
| `PAGE_AGENT_BROWSER_PROXY_BYPASS` | 用逗号或换行分隔域名、IP、主机通配符或 `<local>`（不含点的主机名）。不填 URL 或路径，未设代理时忽略此项 |

确认 `/data/page-agent` 已[持久化或备份](#保留数据与迁移)后，重新创建容器。启用代理时，地址或绕过列表格式错误会阻止启动，原因见日志。启动时不检查代理是否可连。

在扩展「系统配置 → 浏览器代理 → 代理控制状态」查看生效配置：

- 代理用于网页、模型请求和扩展发起的 MCP 连接，不影响 MCP Server。仅服务端模式忽略此配置，`HTTP_PROXY`、`HTTPS_PROXY` 和 `ALL_PROXY` 不作为浏览器代理。
- 流程规则优先，其余请求使用环境代理。命中绕过列表时直连。环境代理不读取或覆盖手动配置及认证；清空或移除后，普通窗口恢复已保存的手动配置。没有适用规则时，扩展释放代理控制。
- 无痕窗口默认不启用扩展。在 `chrome://extensions` 打开 Page Agent 详情，开启「允许无痕模式」后可用流程规则和环境代理，不继承普通窗口的手动配置。持久化浏览器数据会保留此授权。

### 仅启动 MCP Server

要在带浏览器镜像中停用浏览器，在 `docker/.env` 中设置：

```dotenv
PAGE_AGENT_BROWSER_ENABLED='false'
```

仅接受 `true` 和 `false`，留空默认 `true`。首次初始化仍需填写至少 12 个字符的 `PAGE_AGENT_PAIRING_PASSWORD`。

设为 `false` 后，端口 `9998`、`9999` 和外部扩展连接可用；端口 `10000`、容器内网页操作、桌面截图、扩展启动同步及模型密钥注入不可用。浏览器数据保留，改回 `true` 并重新创建容器即可恢复。若不需要浏览器依赖，请用[纯服务端镜像](#纯服务端镜像)。

### Node.js 内存

两种镜像中，每个 Node.js 进程的 V8 老生代堆内存上限默认为 256 MiB。在对应的 `.env` 中调整，例如：

```dotenv
NODE_OPTIONS='--max-old-space-size=512'
```

已有 `NODE_OPTIONS` 时保留其他参数。显式留空由 Node.js 决定上限。此项不限制进程总内存、Chromium 或整个容器。

### 自定义镜像或部署多个实例

| 需求 | 操作 |
| --- | --- |
| 自定义镜像 | 在 `docker/.env` 填写完整镜像名和标签；构建前 `export` 同名同值的变量 |
| 多个实例 | 每个实例使用独立项目目录和 `data/`，设置不同的 `COMPOSE_PROJECT_NAME` 与宿主机端口 |
| 注入模型密钥 | 在 `docker/.env` 中按示例填写模型 ID 对应的变量 |
| 模型 ID 含 `-`、`.`、`:` | 在 Compose 的 `environment` 中直接填写完整键名和值 |

构建脚本只读取 shell 环境，不自动加载 `docker/.env`。

## 访问服务

| 地址 | 用途 |
| --- | --- |
| `https://localhost:10000/` | 查看和操作浏览器，仅在浏览器启用时提供 |
| `ws://127.0.0.1:9999` | 扩展连接 MCP Server |
| `http://127.0.0.1:9998/mcp` | 外部 HTTP MCP 客户端，使用独立 Bearer 令牌 |

### HTTPS 与远程访问

首次启动生成 `data/tls/selkies.crt` 和 `data/tls/selkies.key`，后续复用。可替换为受信任的证书链和私钥，证书 SAN 须包含实际访问的域名或 IP。

Selkies 网页认证默认关闭，可按下文启用，或通过认证反向代理、SSH 隧道限制访问。

### Selkies 网页登录密码

在 `docker/.env` 中配置：

```dotenv
SELKIES_ENABLE_BASIC_AUTH='true'
SELKIES_BASIC_AUTH_USER='admin'
SELKIES_BASIC_AUTH_PASSWORD='替换为你的独立登录密码'
```

三项一起启用，重新创建容器后生效。网页登录密码、配对密码和 HTTP Bearer 令牌相互独立。

### 多人或多个标签页访问

多个客户端打开同一地址时共享同一浏览器桌面；仅观看可使用 `https://localhost:10000/#shared`。

### 浏览器桌面截图

Chromium、Selkies 和 MCP Server 共用 Xvfb 显示器 `:99`。MCP 通过 `scrot` 截取完整桌面，包含页面、浏览器栏和弹窗，原样返回图片字节；截图不依赖 Selkies 网页连接或视频编码。

Openbox 通过 [`openbox.xml`](openbox.xml) 将浏览器窗口设为无边框、最大化。逻辑桌面为 1920×1080，`PAGE_AGENT_DISPLAY_SCALE` 同时控制浏览器渲染密度和显示器物理尺寸。

在 `docker/.env` 中设置倍率，仅支持以下值；未设置或留空时使用 `2`，其他值启动报错。

| 值（渲染倍率） | 全屏截图物理尺寸 |
| --- | --- |
| `1` | 1920×1080 |
| `2`（默认） | 3840×2160 |
| `3` | 5760×3240 |

3 倍配置示例：

```dotenv
PAGE_AGENT_DISPLAY_SCALE='3'
```

修改倍率按[环境变量配置](#启用可选环境变量)生效；较高倍率会增加渲染和传输开销。旧镜像需先按[日常更新](#日常更新)升级。

外部 MCP 客户端通过 `POST` 工具截取全屏 PNG：

```json
{"uri":"/local/screenshot","body":{"format":"png"}}
```

结果包含 `width`、`height`、`format` 和 MCP `image` 内容块（Base64），最多 8 MiB、2000 万像素。图片超限时可缩小区域或使用 JPEG。

区域截图的 `region: {x,y,width,height}` 使用原图物理像素，坐标非负且区域须完全位于显示器内。`quality` 控制编码压缩，不改变分辨率；PNG 始终无损。模式、格式和延迟参数见 [MCP 桌面操作](../docs/Page-Agent-11-MCP服务.md#桌面操作)。

扩展内使用 `/local/connections/{connectionId}/desktop/screenshot`，需启用连接的桌面权限。流程使用 `localScreenshot` 节点，定时截图由调度触发。

镜像缺少 `scrot`、`openbox` 或 `xprop` 时，按[依赖更新说明](#依赖也发生变化时)重新构建并创建容器。

## 保留数据与迁移

**升级或迁移时，保留 `docker/.env` 和整个 `data/`。**

重建容器沿用原 `data/` 时，扩展配置、授权和配对凭据会保留。启动时指定的客户端名称（`PAGE_AGENT_CLIENT_NAME` 或内置连接文件中的 `clientName`）和模型密钥（`PAGE_AGENT_MODEL_API_KEY_*`）优先于扩展中的设置。

| 宿主机位置 | 容器内位置 | 用途 |
| --- | --- | --- |
| 当前项目根目录 | `/app` | 服务端启动目录 |
| 当前项目根目录下的 `data/` | `/data/page-agent` | 认证、浏览器状态、证书和备份 |

每个容器使用独立的 `data/`。HTTP 操作者对 `/app` 有全部权限，包括 `docker/.env` 和 `data/`。Bash 以 root 运行，所选目录只决定启动位置。

扩展默认无目录权限。请挂载所需目录，在服务端 `/config → 连接配置 → 目录管理` 按客户端授权。仅需访问部分文件时，不要授权整个 `/app`。

### 从旧目录布局迁移

1. 使用原 Compose 配置停止旧容器。
2. 将环境文件迁至 `docker/.env`，按示例合并配置；已配置的 `PAGE_AGENT_BUILTIN_CONNECTIONS_FILE` 路径改为 `/data/page-agent/...`。
3. 保留原 `data/`，更新镜像和 Compose，将数据挂载到 `/data/page-agent` 后按本文命令启动；无需移动宿主机数据。

### 数据文件用途

```text
data/
  auth.json                       服务端身份与凭据校验信息
  directory-grants.json           目录与客户端权限
  http-mcp-clients.json           服务端 HTTP MCP 连接、认证信息与扩展授权
  audit/                          审计
  browser/                        Chromium 配置、扩展本地存储和配对凭据
  browser.lock                    浏览器进程锁
  browser-cache/
    selkies/                      浏览器磁盘缓存
  browser-home/                   浏览器账户的主目录、下载与访问层缓存
  tls/
    selkies.crt                   Selkies HTTPS 证书
    selkies.key                   对应私钥
  builtin-connections.json         可选的额外连接配置
  archive/
    index.json                    备份桶、版本索引、客户端和操作状态
    <bucket>/<version>.json        不可变备份版本
```

## 添加额外连接

容器浏览器默认使用本机连接 `container-local` 作为同步源和备份目标。该 ID 保留；默认开放 ARP 读、写、删除权限，关闭执行权限。[目录权限](#保留数据与迁移)在服务端单独配置。

首次创建或地址变更时应用清单中的别名与远程操作权限（`arpPermissions`），其余情况沿用已保存设置。`PAGE_AGENT_LOCAL_CONNECTION_ALIAS` 指定本机连接的初始别名，`workspaces` 不授予目录权限。

需要连接其他服务端时：

1. 将 [`docker/builtin-connections.example.json`](builtin-connections.example.json) 复制到 `data/builtin-connections.json`。
2. 填写地址、服务端配对密码和权限；远程连接使用 WSS。
3. 在 `docker/.env` 中设置 `PAGE_AGENT_BUILTIN_CONNECTIONS_FILE=/data/page-agent/builtin-connections.json`，重新创建容器。

含真实密码的文件保存在 `data/`，不放入通用发布包。完成配对后，连接使用已保存的凭据。

| 连接选项 | 作用 |
| --- | --- |
| `autoSync: true` | 指定自动同步源；额外连接最多一条，替换本机同步源 |
| `backup: true` | 增加备份目标；可有多条，本机连接仍保留为备份目标 |
| `bucket` | 本机备份在此连接上的写入桶；单独填写不会开启同步或备份 |

`bucket` 用作初始备份桶；已有保存设置时，以「自动备份」中的配置为准。本机连接的初始桶为 `default`。

## 添加 HTTP MCP 服务器

在服务端 `/config → 连接配置 → HTTP MCP 客户端` 添加连接，或使用启动清单。服务端无需浏览器在线即可调用远端工具。连接失败后每分钟重试，可在「运行状态」查看。

**启用容器浏览器时，清单中的连接和凭据也会写入扩展「HTTP MCP 服务器」。** `authorizedClientIds` 只控制经服务端转发的调用。若只允许服务端持有凭据，请在服务端配置页添加连接，不放入共用清单。

例如，在宿主机 `data/http-mcp-servers.json` 中保存：

```json
{
  "version": 1,
  "servers": [
    {
      "id": "container-example",
      "name": "示例 MCP 服务",
      "url": "http://mcp-service:8080/mcp",
      "bearerToken": "<服务访问令牌>",
      "protocolVersion": "2025-06-18",
      "enabled": true
    }
  ]
}
```

- ID 不得与其他清单项或页面配置重复。与扩展共用时，ID 以 `container-` 开头，后接英文字母、数字、下划线或连字符，总长不超过 100。
- 地址须能从容器内访问，`127.0.0.1` 仅指向当前容器。无需认证可省略 `bearerToken`，`headers` 和 `headersText` 不可并用。含真实令牌的文件不放入通用发布包。

在 `docker/.env` 中设置 `PAGE_AGENT_HTTP_MCP_SERVERS_FILE=/data/page-agent/http-mcp-servers.json`。修改文件或环境变量后，重新创建容器生效。

服务端的内置连接参数只读。页面保存的扩展授权优先于清单，重启后保留。清单字段见 [`docker/.env.example`](.env.example)。

扩展按 ID 和地址更新连接：

- 地址不变时，只覆盖清单指定的字段，保留 Cookie 开关。令牌或请求头设为空字符串可清除原值。
- 地址变更时，清空未重新提供的认证并关闭 Cookie。
- 移除条目会删除对应的扩展记录并归档工具知识，保留手动添加的其他服务器。

## 备份与同步

### 创建备份

1. 在「连接配置 → 自动备份」选择连接，保存桶名、开关、间隔和保留数量。
2. 点击「立即备份」。
3. 在「备份版本」中，将需要同步的版本标记为可同步。

各连接的备份策略独立；关闭自动备份后仍可手动备份。

桶名必填，默认 `default`；长度为 1–80 个字符，以英文字母或数字开头，仅允许英文字母、数字、`_`、`-`，禁用 `constructor`、`prototype`。

### 手动同步指定版本

1. 确认连接就绪、版本兼容、依赖和权限齐全。
2. 等待当前运行任务结束。
3. 选择已标记为可同步的版本，点击「同步所选版本」。

实际应用配置期间暂停其他任务。失败后在对应连接的「同步和备份日志」中重试；已部分写入时，须重试原操作后再切换同步源或备份目标。

### 容器启动时自动同步

启动自动同步仅适用于容器中的普通浏览器窗口。准备已标记为可同步的版本，在 `docker/.env` 中设置以下变量后重新创建容器。

| 变量 | 示例 | 用途 |
| --- | --- | --- |
| `PAGE_AGENT_AUTO_SYNC_BUCKET` | `shared-config` | 启动同步的读取桶，必须是所选版本所在的桶；不覆盖备份写入桶 |
| `PAGE_AGENT_AUTO_SYNC_VERSION` | `v000001` | 指定要加载的版本 |
| `PAGE_AGENT_AUTO_SYNC_ENABLED` | `true` | 默认开启；设为 `false` 可关闭 |

未指定版本时不执行启动同步，正常连接重连不重复同步。升级、回退或切换桶时修改目标并重新创建容器，保留 `data/`。

指定版本并开启自动同步后，每次浏览器启动都会应用该版本，覆盖同步范围内的本地配置；关闭自动同步时保留本地配置。

备份写入桶与同步读取桶独立配置。桶属于各自服务端，相同名称不表示同一个桶：

| 配置位置 | 方向 | 示例 |
| --- | --- | --- |
| `data/builtin-connections.json` 的 `connections[].bucket` | 本机配置 → 该连接服务端的备份桶 | `instance-backup` |
| `docker/.env` 的 `PAGE_AGENT_AUTO_SYNC_BUCKET` | 同步源服务端的版本 → 本机配置 | `shared-config` |

例如，额外连接设置 `autoSync: true`、`backup: true`、`bucket: "instance-backup"`，读取该服务端已标记可同步的 `shared-config/v000001`：

```dotenv
PAGE_AGENT_BUILTIN_CONNECTIONS_FILE=/data/page-agent/builtin-connections.json
PAGE_AGENT_AUTO_SYNC_BUCKET=shared-config
PAGE_AGENT_AUTO_SYNC_VERSION=v000001
PAGE_AGENT_AUTO_SYNC_ENABLED=true
```

启动读取远端 `shared-config/v000001`，自动、手动及同步前的保护备份写入远端 `instance-backup`；本机连接备份到本机 `default` 桶。

未指定读取桶时，依次使用同步源连接文件的 `bucket`、`default`。未指定额外同步源时，使用容器本机服务端。

### 同步日志与旧备份

| 位置 | 内容 |
| --- | --- |
| 连接配置 → 自动同步 → 同步源日志 | 所选同步源的结果、错误和告警 |
| 自动备份 → 选择连接 → 同步和备份日志 | 连接操作、实际桶名及失败重试入口 `Retry` |
| 服务端标准输出 | 开始、完成、失败和告警，包含客户端、桶、版本及操作 ID；远端同步源需查看远端日志 |

`archive/index.json` 中，`operations` 记录操作，`buckets.*.versions` 记录备份版本。同一客户端内容未变化时复用版本，同一启动目标失败时复用失败操作记录。

当前同步协议为 7，扩展与 MCP Server 需匹配，旧格式 7 备份仍可读取。旧备份缺少 Skill 或 HTTP MCP 配置时，保留本机对应配置，跳过缺失引用并告警；完整恢复需在来源端升级后重新备份、标记可同步，再更新启动版本。

### 权限与数据影响

| 操作 | 所需 ARP 权限 |
| --- | --- |
| 备份 | 读取 |
| 同步 | 读取、写入；有删除权限时清理多余配置，无删除权限时保留并告警 |

| 数据 | 同步或备份行为 |
| --- | --- |
| 本地配置 | 同步前先保存备份，再替换；具有删除权限时清理所选版本之外的可写配置 |
| 自定义 Skill（含导入的 Skill） | 备份正文、附属资源、状态及标签；恢复后映射助手引用 |
| HTTP MCP 服务器配置 | 备份名称、地址、启用状态、Bearer Token、Header、Cookie 使用开关、超时和协议版本；恢复后映射助手引用 |
| 内置只读资源、话题、消息、附件、运行报告 | 同步时保留 |
| 模型 API Key、模型认证 Headers、MCP 连接配对身份、浏览器 Cookie 内容、应用和普通知识库内容 | 不进入配置备份 |

工具目录和连接会话不进入备份；恢复后可在 HTTP MCP 页面刷新工具目录。模型密钥通过 `.env` 单独注入。配置备份不能代替整个 `data/` 的备份。

配置备份为明文 JSON，包含 HTTP MCP 令牌和 Header，版本文件权限为 `0600`。`data/` 和实际 `.env` 已排除在 Git、发布包和构建上下文之外，手动复制时仍包含凭据。

服务端自动生成的配对密码和 HTTP Bearer 令牌会写入启动日志；容器配对密码由 `.env` 提供，HTTP 令牌可通过 `PAGE_AGENT_HTTP_BEARER_TOKEN` 显式设置。Bash 审计默认记录命令原文，含参数中的密钥；`--audit-command-content hash` 可改为只保存摘要。

## 构建问题与参考

### 提示项目文件缺失

```text
Project root must contain MCP server source or bundle: <项目根目录>
```

检查项目根目录：服务端构建需要 `mcp-server/index.js` 或 `mcp-server/page-agent-mcp-server.cjs`，单独构建 `base` 除外。扩展构建需要 `manifest.json` 和已构建的服务端镜像。

### 源码与 release 如何构建

脚本默认使用所在项目的源码或解压文件。也可指定发布目录，例如：

```bash
./docker/mcp-server/build.sh mcp-server ./dist/page-agent-server-1.4.0
./docker/build.sh page-agent ./dist/page-agent-extension-1.4.0
```

纯服务端部署只需第一条命令。相对路径以当前执行目录为准。

### 构建参数

| 参数或规则 | 行为 |
| --- | --- |
| `docker/build.sh` 不传构建层、`page-agent` 或 `all` | 从已有服务端镜像构建 `browser-runtime`、`page-agent` |
| `docker/build.sh browser-runtime` | 只构建浏览器运行层 |
| `docker/mcp-server/build.sh` 不传构建层、`mcp-server` 或 `all` | 构建 `base` 和可独立运行的 `mcp-server` 镜像 |
| `docker/mcp-server/build.sh base` | 只构建基础工具层 |
| 命令别名 | 扩展脚本中 `app` 等同于 `page-agent`，`browser`、`runtime` 等同于 `browser-runtime`；服务端脚本中 `server` 等同于 `mcp-server` |
| 项目目录 | 在 `mcp-server` 或 `page-agent` 后指定。`base` 不接受项目目录，`browser-runtime` 使用脚本目录 |
| Dockerfile 来源 | 始终使用构建脚本所在目录中的文件 |
| Compose 构建 | 仅构建对应 Dockerfile，不负责构建父镜像；完整构建先执行服务端脚本，再执行扩展脚本 |

### 镜像分层

各层依次构建。自定义镜像名时，在构建前 `export` 对应变量：

| 层 | 默认镜像 | 变量 | 内容 |
| --- | --- | --- | --- |
| `base` | `page-agent-base:latest` | `PAGE_AGENT_BASE_IMAGE` | Ubuntu 与基础工具 |
| `mcp-server` | `page-agent-server:latest` | `PAGE_AGENT_SERVER_IMAGE` | Node.js 22 和可独立运行的 MCP Server |
| `browser-runtime` | `page-agent-runtime:latest` | `PAGE_AGENT_RUNTIME_IMAGE` | Chromium、Playwright、Xvfb、Openbox 和 Selkies |
| `page-agent` | `page-agent:latest` | `PAGE_AGENT_IMAGE` | 扩展与浏览器启动脚本 |
