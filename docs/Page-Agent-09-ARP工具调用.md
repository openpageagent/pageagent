# Page Agent ARP 工具调用

模型通过固定工具调用资源或询问用户。

## 固定工具

协议提供七个固定工具，实际可用范围由入口和权限决定：

```text
GET  POST  PUT  PATCH  DELETE  OPTIONS  ASK_USER
```

资源工具 schema 描述通用 Web 请求外层，业务能力由资源路径和 RouteContract 定义。
同一 generation 内工具集合和 schema 保持稳定。

| 方法 | 模型输入 |
| --- | --- |
| GET | `uri`，可选 `responseMode`、`ifNoneMatch` |
| POST | `uri`，路由需要时的 `body` |
| PUT | `uri`、完整 `body` |
| PATCH | `uri`、非空 `patch` |
| DELETE | `uri`，路由声明时才有 `body` |
| OPTIONS | `uri`，可选 `match`、`relation`、`cursor`、`limit` |
| ASK_USER | `mode`、`prompt`，选择模式可附 `choices`；只询问当前资源和运行时无法提供、且会改变结果的用户事实 |

写入方法还支持 `preconditions` 和 `idempotencyKey`，按路由契约提供。
PATCH 可指定 `contentType: "application/merge-patch+json"`，省略时由运行时补全。

外层 schema 是闭合对象。
GET 不接受独立 `query` 或 body；PATCH 不用 `body` 代替 `patch`；`resourceUri` 等同义字段不属于当前协议。

完整字段约束、响应及错误码见 [ARP 协议](./Page-Agent-10-ARP协议.md)。

## 查找资源

路径来自当前权限下的资源目录、上下文 URI、响应 `links` 或 `OPTIONS`。资源 ID 使用查询得到的真实值。

路径或参数未知时，对最窄的已知资源调用 `OPTIONS`。返回的 RouteContract 描述 query、body、patch、前置条件和输出；`OPTIONS` 本身不读取业务数据或执行动作。

## 读取

GET 查询参数写在 `uri` 中：

```json
{ "uri": "/flows/flow_123?view=validation" }
```

数组使用重复参数，例如 `/recordings/r_1?fromSeq=1&toSeq=3&kinds=click&kinds=navigate`。

参数类型由目标路由的 schema 定义。

需要 ETag 等元数据时设置 `responseMode: "full"`。模型收到的内容仍会脱敏。大结果按回执的 `detail.uri` 读取同一次执行的详情，不要重跑工具。

自动卸载不需要先执行话题治理或生成摘要。例如 `GET /runs` 的回执可能包含以下字段（示例按 token 估算，不是服务端实报）：

```json
{
  "ok": true, "performed": "no", "readOnly": true,
  "detail": { "method": "GET", "uri": "/current/offloaded?sequence=42&role=tool", "dataPath": "" },
  "auto": {
    "reason": "大结果黑名单超出剩余空间的 10%", "rule": "priority_10pct", "version": 1,
    "group": "runs", "inputLimit": 100000, "remainingBefore": 70000,
    "estimatedTokens": 8000, "thresholdTokens": 7000, "policy": "OPTIONS /current/offloaded"
  }
}
```

用 `OPTIONS /current/offloaded` 查询[判定算法与适用范围](./Page-Agent-10-ARP协议.md#自动卸载)。只需要第一条运行状态时，按示例请求 `GET /current/offloaded?sequence=42&role=tool&path=%2Fitems%2F0%2Fstatus`。若 `dataPath` 非空，将它加在业务字段路径前一起编码。`detail.available=false` 表示不能按此回执读取。

## 话题治理

助手可从当前上下文移出不再需要的明细，或用摘要替代它们。先用 `GET /current/offloads` 列出候选，按 `sequence` 和 `toolCallId` 确认目标。

例如，用 `POST` 将两次查询归纳为一条摘要。将序号换成实际值，`summary` 只概括所选记录：

```json
{
  "uri": "/current/offloads",
  "idempotencyKey": "handoff-queries-02",
  "body": {
    "action": "summarize", "sequences": [31, 37],
    "summary": {
      "objective": "确定可用查询条件", "constraints": [], "decisions": [],
      "verifiedFacts": ["按编号查询可唯一定位，按名称有重名"],
      "completedActions": [], "pendingItems": [], "failuresAndDoNotRepeat": [], "resourceRefs": []
    }
  }
}
```

回执中的 `summarySequence` 标识新摘要。只需卸载时改用 `action: "offload"`，省略 `summary`。两种操作都不会额外请求模型。

### 查回已卸载的对话详情

用 `GET` 读取回执中的 `records[].detail.uri`。在指定字段中搜索时，将 JSON Pointer 编码后传给 `path`。例如，在 `/items/0/title` 中精确查找 `Alpha`，再从命中位置续读：

```text
GET /current/offloaded?sequence=31&path=%2Fitems%2F0%2Ftitle&q=Alpha&fixedStrings=true&caseSensitive=true
GET /current/offloaded?sequence=31&path=%2Fitems%2F0%2Ftitle&offset=12
```

续读时保留 `sequence` 和 `path`，去掉搜索参数，将返回的 `matchOffset`（示例为 12）填入 `offset`。筛选和分页见[话题治理与卸载详情契约](./Page-Agent-10-ARP协议.md#话题治理与卸载详情契约)。

## 写入与执行

1. 读取目标资源及其契约；需要版本保护时，取得同一 URI 的当前 ETag。
2. 按方法提供 `body` 或非空 `patch`，将 ETag 放入 `preconditions.ifMatch`。
3. POST 和非天然幂等 PATCH 使用 `idempotencyKey`；一次操作的重试复用同一个键。
4. 检查响应状态和 `receipt`。`accepted` 仅表示受理，`performed` 表示副作用；异步任务通过返回的运行 URI 查询结果。

PATCH 使用 `application/merge-patch+json`，字符串和数组按字段整体替换。DELETE 仅在路由契约声明时接受 body。

每次写入或执行请求表达一个用户意图；存在副作用的调用顺序执行。
`performed: "unknown"` 时保留原幂等键，读取状态确认结果，不通过更换键重放操作。

本地操作通过 `GET /local` 取得完整调用 URI；文件、Bash 和图片定位需指定连接与目录，其他桌面操作只需连接。取消后的结果判断见 [MCP 服务](./Page-Agent-11-MCP服务.md#执行限制与结果)。

## 内置工具

调用 `POST /utilities/{tool}/{operation}` 时只传 `input` 和可选的 `options`。例如计算 SHA256：

```json
{
  "uri": "/utilities/hash/digest",
  "body": { "input": "abc", "options": { "algorithm": "SHA256" } }
}
```

工具或参数未知时，用 `GET /utilities`、`GET /utilities/{tool}` 或操作 URI 的 `OPTIONS` 查询契约。目录中的 `uri`、`operationUris` 提供调用地址。

执行结果为 `{tool, operation, value}`，完整 ARP 响应中位于 `primary.data`。
系统默认授予「查看工具列表和参数」(`utilities.read`) 和「执行内置工具」(`utilities.execute`)，以当前入口授权为准。

带 `pluginId` 的条目是只读插件工具。按其 `operationUris` 和参数契约调用，需 `plugins.execute` 及插件所要求的权限，可能访问已授权的服务端。

工具范围、输入输出和限制见[开发者工具箱](../builtin-apps/developer-tools/README.md)。Developer Utils 的 HTML/Markdown 页面预览不属于计算资源。

## 错误处理

| 结果 | 后续操作 |
| --- | --- |
| `404`、`405`、`422` | 检查错误详情，必要时对已知 URI 读取 `OPTIONS` |
| `428` | 补齐契约要求的前置条件 |
| `412` | 重新读取资源，核对修改后再提交 |
| `403` | 检查当前授权范围 |
| `performed: "unknown"` | 查询实际状态，确认结果后再决定是否重试 |

## 规范化边界

运行时规范化固定方法名的大小写和首尾空白，按路由 schema 转换查询参数类型；契约明确时补全空对象、Merge Patch 类型或幂等键。

未知路径、额外字段和越界参数返回错误。
运行时不把相似路径自动映射，不将 JSON Patch 改为 Merge Patch，也不补造业务字段或拆分多个动作。
