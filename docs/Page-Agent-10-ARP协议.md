# Page Agent ARP/1 协议

ARP/1（Agent Resource Protocol）是 Page Agent 的统一资源接口。模型通过固定的方法和 Web request-target 访问页面、浏览器、Flow、Conversation、Knowledge、运行记录和外部连接。

## 协议面

模型侧固定使用七个工具：

```text
GET  POST  PUT  PATCH  DELETE  OPTIONS  ASK_USER
```

`OPTIONS` 描述当前权限下可用的能力；响应 `links` 提供可用 URI。`ASK_USER` 获取缺失的用户事实，不改变权限。调用步骤见 [ARP 工具调用](./Page-Agent-09-ARP工具调用.md)。

ARP 请求由四部分组成：

```text
HTTP 方法 + canonical resource path + 可选 query + Runtime 前置条件
```

所有写入经过中央 Router 的 schema、权限、幂等和审计检查。

## 资源路由

```text
/page                 页面读取与交互
/browser              Tab、Window、下载和 CDP
/flows                Flow、节点和运行
/flow-groups          FlowGroup 和运行
/conversations        对话、消息、事件和生成
/current/offloads     列出或卸载当前话题记录，卸载时可附摘要
/current/offloaded    只读查询已卸载的详情
/runs                 运行状态、报告和调试快照
/recordings/{id}       页面录制素材
/pages                页面配置
/scripts              脚本及运行
/apps                 应用、源码、数据和动作
/schedules            定时任务
/url-triggers         URL 触发器
/knowledge            知识条目
/knowledge-settings   知识设置
/skills               Skill 及其资源
/assistants           Assistant 配置
/node-types           Flow 节点目录
/model-services       模型服务
/connections          MCP 服务端连接、目录授权与客户端通信
/mcp-servers           外部 MCP 服务器和工具
/mcp-calls             MCP 调用记录
/local                本地文件、命令、桌面及环境查询
/utilities            内置工具
/system-settings      系统设置
/mail-settings        邮件设置与发送
/config               扩展配置
```

完整路径目录由 `ResourceRegistry` 在运行时按权限和连接状态生成。资源 ID 是查询返回的不透明字符串。

上述为扩展内资源目录。服务端本地能力与客户端转发入口见 [MCP 服务](./Page-Agent-11-MCP服务.md)。

## URI

canonical path 使用小写 kebab-case 资源名：

```text
/flows/{flowId}
/flows/{flowId}/runs
/conversations/{conversationId}/messages
```

GET 的筛选、分页和视图参数属于同一个 request-target：

```text
GET /flows/flow_123?view=validation
GET /recordings/r_1?view=events&fromSeq=1&toSeq=3&limit=20
```

GET 没有 body，也没有模型侧独立 `query` 字段。query 只能包含 RouteContract 声明的扁平标量或重复标量数组。外部 URL 和浏览器内部 URL 不能直接作为 ARP URI；页面导航或外部调用使用对应资源的参数。

## 方法语义

| 方法 | 语义 |
| --- | --- |
| GET | 读取 Representation，安全且幂等 |
| POST | 创建资源或记录一次 Interaction、Run、Call 等动作 |
| PUT | 使用完整 Representation 创建或替换，幂等 |
| PATCH | 使用非空 Merge Patch 局部修改 |
| DELETE | 删除资源或取消已声明可取消的 Operation |
| OPTIONS | 返回当前作用域的资源、方法、schema 和 links |

PATCH 的 media type 为 `application/merge-patch+json`，不接受 JSON Patch 操作数组。POST 和非天然幂等 PATCH 使用 Idempotency-Key。

## 输入合同

固定工具 schema 只负责外层，业务字段由 RouteContract 的 JSON Schema 定义：

| 工具 | 字段 |
| --- | --- |
| GET | `uri`；可选 `responseMode: "content" / "full"`、`ifNoneMatch` |
| POST | `uri`、按契约提供的 `body` |
| PUT | `uri`、完整 `body` |
| PATCH | `uri`、非空 `patch`；可选 `contentType` |
| DELETE | `uri`；仅契约声明时提供 `body` |
| OPTIONS | `uri`；可选 `match`、`relation`、`cursor`、`limit`（1–4） |
| ASK_USER | `mode: "input" / "choice"`、`prompt`；选择模式使用 `choices` |

POST、PUT、PATCH、DELETE 均接受 `preconditions` 和 `idempotencyKey`。

`preconditions` 包含 `ifMatch`、`ifNoneMatch`；幂等键长度为 8–256 字符。
具体必填条件由路由声明。

```json
{
  "uri": "/apps/app_example",
  "patch": { "name": "新名称" },
  "preconditions": { "ifMatch": "\"读取到的 ETag\"" },
  "idempotencyKey": "rename-app-example-001"
}
```

示例 ID 和 ETag 需替换为读取到的值。PATCH 的 `contentType` 省略时补为 `application/merge-patch+json`。

## 响应 Envelope

GET 默认返回路由声明的内容。设置 `responseMode: "full"` 可请求完整响应，模型仍只能读取授权、脱敏后的内容：

```json
{
  "protocol": "arp/1",
  "requestId": "arp_request_x",
  "status": { "code": 200, "reason": "OK" },
  "primary": {
    "uri": "/flows/flow_123",
    "type": "Flow",
    "etag": "\"abc\"",
    "data": {},
    "links": [{ "rel": "runs", "href": "/flows/flow_123/runs", "method": "POST" }]
  },
  "receipt": { "performed": "yes", "state": "succeeded" }
}
```

`receipt.performed` 表示副作用状态：`yes` 已产生、`no` 未产生、`unknown` 无法确认。请求完成状态由响应和回执共同描述。

ARP 转发保留目标响应状态和回执。异步操作还返回 `operationUri`、状态和 `retryAfterMs`。

错误包含结构化 `code`、`retryable` 和 `details`。

## 话题治理与卸载详情契约

仅限当前助手在本次运行的话题和分支内调用，不接受外部话题、分支、载荷引用或重放参数。读取工具结果时按原路径和方法重新鉴权。内部请求、系统提示、推理、受限资源和详情查询自身的结果不可查。

| 方法与路径 | 输入与结果 |
| --- | --- |
| `GET /current/offloads` | 只列已完成的 GET／OPTIONS 明细、独立回答和活动摘要的序号等定位信息。按序号倒序，将 `nextBeforeSequence` 传给 `beforeSequence` 翻页。 |
| `POST /current/offloads` | `sequences` 选 1–20 个序号，可不连续。整批成功才生效，每项返回 `sequence`、`changed` 和只读 `detail`。重试复用幂等键。 |
| `GET /current/offloaded` | 只读已卸载的大结果、被摘要替代的记录及主动卸载的明细或摘要。用 `OPTIONS` 查询参数。 |

`action=offload` 不得传 `summary`。`action=summarize` 必须提供[八字段摘要](./Page-Agent-09-ARP工具调用.md#话题治理)，目标非空，至少一项有效交接内容，序列化后不超过 2048 字符。

两种 GET 的 `limit` 默认 8，范围 1–20。`GET /current/offloaded` 每片最多 1024 个 UTF-16 单元，每页约 8000 个序列化字符。

| 详情查询参数 | 用法 |
| --- | --- |
| `role` | 按 `user`、`assistant`、`tool` 或 `summary` 筛选 |
| `sequence` | 指定记录。省略时按序号升序返回，未搜索时工具只列定位信息 |
| `path` | 指定 `sequence` 后用 JSON Pointer 取字段。字符串按原文读取，其他值返回脱敏后的 JSON |
| `q` | 默认按正则逐行匹配（最多 256 字符），忽略大小写。每行只返回首个命中，行号从 1 开始 |
| `fixedStrings`、`caseSensitive` | 前者设为 `true` 按字面匹配（最多 4096 字符），后者设为 `true` 区分大小写 |
| `context`、`before`、`after` | `context` 指定命中行前后的行数（默认 0）。`before`、`after` 分别覆盖前、后行数，均为 0–20 |
| `offset` | 须指定 `sequence`，不能与 `q` 并用。与 `matchOffset` 均从 0 起按 UTF-16 单元计，保留原换行。片段不全时按 `contextRange.offset` [续读原文](./Page-Agent-09-ARP工具调用.md#查回已卸载的对话详情) |
| `cursor` | 传入 `nextCursor` 翻页。话题、分支、卸载版本或查询条件变化后须重新查询 |

### 自动卸载

工具结果首次进入主模型上下文时，按剩余空间保留原结果或改用回执。自动卸载不改变 ARP 响应、客户端契约或 Journal 中的工具原文，也不额外请求模型。

用 `OPTIONS /current/offloaded` 查询规则和适用范围。`/current/offloaded` 与 `/current/offloads` 的结果不递归卸载。

`C` 为主模型扣除输出和安全预留后的有效输入容量，`R` 为这条结果入窗前的剩余量（最低为 0），`T` 为正常模型可见内容的估算 token 数。按下列顺序判定：

1. 命中大结果黑名单且 `T > R/10` 时优先卸载，`auto.rule=priority_10pct`。
2. 未命中优先规则时，`R ≥ 0.6C` 保留原结果；`R < 0.6C` 时，所有工具都适用动态规则 `T > R²/(6C)`，命中时 `auto.rule=dynamic`。例如 `C=100000、R=30000、T=2000` 时，结果未超过 3000，但超过动态阈值 1500。

等于某条阈值不触发该条。若连精简回执也不比正常结果省 token，则保留正常结果。回执保留执行事实，`auto` 说明原因、规则、判定时的数值和可用的规则查询入口；有权限时 `detail.uri` 只读同一次执行的快照。见[回执示例](./Page-Agent-09-ARP工具调用.md#读取)。

黑名单按原调用的方法、规范化路由及返回形态匹配，不代表授予访问权限：

| 分组 | 适用范围 |
| --- | --- |
| `runs` | GET `/runs`、运行详情、`report`、`debug-snapshot`、应用运行详情；POST 流程或脚本运行且回显 `input`。仅返回受理 ID 的调用不因此入选。 |
| `entity`、`documents` | 流程（不含校验）、节点、流程组、脚本、计划、页面源、URL 触发器、助手实体及集合；知识 grep、知识与技能多条目录、正文、技能资源。含返回完整实体的创建或更新。 |
| `catalog`、`source`、`app_data` | GET 节点类型和内置工具目录、应用能力与依赖、草稿及发布版代码/字段/文件（不含文件清单）、插件定义/贡献/编写说明/源文件；GET、PUT 应用数据。 |
| `browser`、`recording` | GET 标签/下载列表、分页或标记不完整的页面/元素/媒体列表，POST 页面 JavaScript 与 GET 对应交互结果，POST/GET CDP 命令与结果，GET 录制 `view=events/search`。 |
| `remote`、`local` | GET MCP 工具定义、`/mcp-calls` 列表和详情、连接日志/客户端/工具列表；POST 客户端工具调用及 ARP 转发；POST 工作目录 `read/grep/bash`、剪贴板 `read`、窗口 `list`。MCP 异步受理和实际取数分别判断。 |
| `plugin`、`utility` | 插件动态能力和注册资源；POST 内置工具的批量、文本/结构化转换、编码解码等变长操作。 |
| `snapshot`、`contracts`、`error_snapshot` | GET 配置分区/备份及会话 `events/search/export`；OPTIONS 目录、匹配及 MCP 服务、应用、插件、流程、技能契约；附带当前对象或上游响应的错误。受限结果不提供越权回读。 |

源端分页、字段投影、源码与媒体各自的大小约束，以及最终的输入预算和压缩保护仍生效。

## 权限与并发

授权链为：

```text
Assistant resourcePolicy
  -> trusted permissionScope
  -> RouteContract.requiredPermissions
  -> Router authorizeResourceRequest
```

模型请求不能声明权限。权限不足返回 `403 FORBIDDEN`。

`POST /flows/{flowId}/runs` 要求发起方具备 `runs.execute`。从内置对话、侧边栏、配置中心或定时任务启动的流程（含流程组子流程）以 `flow:<runId>` 执行，启动参数不能指定权限。

- 本地节点预检和执行需 `local.execute`，仍受连接、目录和桌面授权限制。
- 插件节点、流程脚本和工具调用插件时，使用流程的插件读取、执行权限及该插件已获授权的范围。
- `runAssistant` 按助手策略调用工具。单节点调试、独立脚本和模型直接调用不继承流程权限。应用与外部 MCP 的授权限制仍有效。

不同入口可用的资源和方法由可信上下文限制，MCP 的调用范围见 [MCP HTTP API](./Page-Agent-11-MCP服务.md#http-api)。

写操作按路由要求在 `preconditions.ifMatch` 中携带读取到的 ETag；缺失返回 `428`，不匹配返回 `412`。

所有请求经过：URI 规范化、路由匹配、输入校验、权限和前置条件、幂等检查、Adapter 执行、输出校验、脱敏审计和 Envelope 序列化。

## 页面资源

页面内容不会因入口绑定而自动读取。模型先读取：

```text
GET /page/current
```

页面动作使用资源化 POST，例如：

```text
POST /page/clicks
POST /page/fills
POST /page/selections
POST /page/scrolls
POST /page/waits
POST /page/javascript-executions
```

动作参数使用 canonical locator；执行前由页面引擎在当前 document 重新解析。
定位失效返回 `TARGET_NOT_FOUND` 或 `TARGET_STALE`，不会静默替换相似元素。

`PagePerceptionEngine` 读取页面，`PageActionEngine` 执行动作并记录事实，`PageVerificationEngine` 验证结果并生成回执。

标签页创建、激活和关闭按浏览器返回结果确认；页面加载和业务条件单独验证。

导航会使旧文档的元素定位失效，Runtime 不自动读取新页面或重放动作。CDP lease 按 generation 持有，在 generation 终态统一释放。

## Conversation 与 Recording

创建话题、发送消息、读取事件或取消生成：

```text
POST   /conversations
POST   /conversations/{id}/messages
GET    /conversations/{id}/events
DELETE /conversations/{id}/generations/{generationId}
```

Recording 使用一个 canonical path，通过 query 选择视图：

```text
GET /recordings/{id}
GET /recordings/{id}?view=events&fromSeq=1&toSeq=3
GET /recordings/{id}?view=search&q=checkout&context=1
```

读取 Recording 除了路由权限，还需要当前 Conversation 和 generation 的授权关联；知道 URI 或 hash 不能绕过该授权。

## 状态码

常见错误码：

```text
400 INVALID_REQUEST              401 AUTHENTICATION_REQUIRED
403 FORBIDDEN                    404 RESOURCE_NOT_FOUND
405 METHOD_NOT_ALLOWED           409 RESOURCE_CONFLICT
409 IDEMPOTENCY_CONFLICT         412 ETAG_MISMATCH
415 UNSUPPORTED_MEDIA_TYPE       422 SCHEMA_VALIDATION_FAILED
428 PRECONDITION_REQUIRED        429 RATE_LIMITED
502 UPSTREAM_FAILED              503 TEMPORARILY_UNAVAILABLE
504 OPERATION_TIMEOUT
```
