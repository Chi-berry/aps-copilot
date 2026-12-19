# APS 结果推送接口

Ocean 的 K8s 业务服务在排程**写库事务已提交**后，向 Copilot 的 `POST /api/runs` 发送该批次 JSON。提交前需保存稳定的批次号，并将历史记录和最新值一并更新。重试时保持厂区、批次号、时间和结果不变。生产可由 Ocean 通过已有队列异步投递。无需改动堡垒机上的 AS 算法或向浏览器下发服务凭据。

Copilot 服务启动需要配置 DeepSeek。生产或 Docker 环境通过 `DEEPSEEK_API_KEY` 注入。**批次推送、目录读取和健康检查不调用模型**。正常业务问答通过官方 `deepseek-flash` 接口选择工具，按厂区和批次在 Copilot 内部取数。DeepSeek 密钥只供 Copilot 服务使用，与下列厂区口令分开管理。

| 内部接口 | Ocean 服务端使用的凭据 | 用途 |
| --- | --- | --- |
| `POST /api/runs` | `pushToken` | 推送已提交批次 |
| `GET /api/catalog`、`POST /api/ask` | `readToken` | 查看近期目录、查询指定批次 |
| `POST /api/ask-history` | `historyToken` | 临时查询 Ocean 提供的历史快照 |
| `GET /healthz` | 无 | 仅检查服务存活，不验证模型可用性 |

## 可以直接运行的样例

本例使用独立 Copilot 服务，默认地址为 `http://127.0.0.1:3088`。新环境在应用目录运行 `npm run init -- check=测试厂` 生成厂区配置。已有配置时直接使用其中的厂区 ID 和口令。配置模型后运行 `npm start`，再在另一个终端导入样例。Ocean 演示页的 3090 端口仅供访问 Ocean，内部服务端口由演示进程分配。

```sh
npm run import -- examples/schedule.json check demo-01 demo "2026-12-18 08:00:00"
```

远端验证进程可设置 `APS_SERVER` 为服务根地址、`APS_PUSH_TOKEN` 为对应厂区推送口令，使用项目内的 [src/import.js](../src/import.js)。Ocean 对接可参考 [ocean/client.js](../ocean/client.js) 或使用已有 HTTP 客户端，口令从后端密钥管理服务或受保护的环境变量读取。

```http
POST /api/runs HTTP/1.1
Content-Type: application/json
Authorization: Bearer <该厂区的 pushToken>
```

```json
{
  "siteId": "check",
  "runId": "plan-20261218-001",
  "asOf": "2026-12-18 08:00:00",
  "source": "trial",
  "schedule": {
    "schema": 1,
    "base_time": "2026-12-18 08:00:00",
    "machines": [{ "id": "M02", "name": "放电机-02" }],
    "groups": [{ "business_id": "SO-1001", "due_ms": 32400000 }],
    "tasks": [{
      "task_id": "T2", "record_id": "R1", "part_code": "AX-101",
      "stage_order": 2, "code": "EDM", "machine": 0, "group": 0,
      "start_ms": 10800000, "end_ms": 32400000
    }]
  }
}
```

该例只有 1 项任务。应得到当天 11 点至 17 点，恰好按期。完整多工序示例见 [schedule.json](../examples/schedule.json)。真正推送时把完整排程结果对象赋给 `schedule`，不要把 JSON 再编码成字符串。

## 字段和口径

| 字段 | 说明 |
| --- | --- |
| `siteId` | 必须是配置中与推送口令对应的厂区。两个厂区可有相同批次号。 |
| `runId` | 同厂区内稳定的排程版本号，修订请用新号。厂区和批次 ID 均为 1–64 个字母、数字、下划线、短横线或非首位的点。 |
| `asOf` | 该批次生成或发布时间，按厂区当地时间精确到秒。决定缓存排序。时间相同按批次号文本降序，所以序号建议补零。 |
| `source` | `published` 表示发布计划，`trial` 表示历史试排，`demo` 表示合成演示。来源由推送端声明。 |
| `schema`、`base_time` | 当前适配本地 Rust 排程导出的 schema 1。基准时间用于换算偏移量，可与批次生成时间不同。两个时间均用 `YYYY-MM-DD HH:mm:ss`，按厂区本地墙钟计算，不应用服务器时区或夏令时规则。 |
| `machines[]` | `id` 唯一，`name` 可重名。设备清单可以含空闲设备。 |
| `groups[]` | 每项是一组业务单与交期，`business_id` 可重复。`due_ms` 是相对基准时间的毫秒数，允许负数。若携带 `finish_ms`，应等于该组最大任务 `end_ms`。 |
| `tasks[]` | `task_id` 本批唯一，跨批稳定才能对比。网页选中行也要使用同一个任务号。`record_id` 区分同号零件，同一记录必须对应相同零件号和交付组。`part_code` 为零件号，`stage_order` 为非负整数，`code` 为工序代码。拆分任务应分行保留。 |
| `tasks[].machine`、`tasks[].group` | 分别是 `machines` 和 `groups` 从 0 起的整数数组下标。重排数组时同步修正。 |
| `start_ms`、`end_ms` | 相对 `base_time` 的整数毫秒偏移。计划结束不得早于开始。 |

应用不读取 APS 登录令牌、算法参数、求解日志或评分。推荐 APS 只发送上述字段。仅有 `Data.input_data` 的排产输入不能提供完整计划，接口会拒绝。生产系统的正式出参还需要与这里的字段对齐，特别是设备索引、时间单位、业务单和 T0 分组。

## 响应和重试

| HTTP | Ocean 侧处理 |
| --- | --- |
| 201 | 已写入。响应含 `created: true`、`siteId` 与 `run` 摘要。 |
| 200 | 同厂区和批次已有相同规范化内容，按成功处理。忽略未纳入缓存的额外字段。数组顺序参与摘要。 |
| 400、415 | 检查 `error` 提示、字段、时间、UTF-8 和 JSON 类型。暂不支持压缩请求体。 |
| 401、403 | 核查口令的读写角色和厂区授权。 |
| 409 | 同批次内容冲突，或早于当前保留范围。不覆盖已有数据。 |
| 413 | 调整 APS 发送字段或核查应用、反向代理的请求体上限。 |
| 429、5xx、连接超时 | 可使用相同请求做有限次数退避重试。批次推送和历史回查共用一个大请求处理名额。 |

幂等约束以当前保留的版本为准。长期追溯由 Ocean 的历史表负责。

## 查询接口

网页使用原有登录态向 Ocean 的 `POST /ocean/api/ask` 提问。见 [浮窗接入说明](ocean.md#选中行如何参与问答)。以下接口由 Ocean 后端访问。普通用户链路使用已授权厂区的独立口令。`GET /api/catalog` 返回 `mode: "model"` 和授权厂区及批次摘要，包含样例零件号、设备名、批次时间和来源。

### 查询近期批次

对上文的 `demo-01` 样例，选中任务 T2 后可以发送如下内部请求。这里假定它是该厂区第一批，示例省略会话标识。

```http
POST /api/ask HTTP/1.1
Content-Type: application/json
Authorization: Bearer <该厂区的 readToken>

{
  "siteId": "check",
  "runId": "demo-01",
  "previousRunId": null,
  "selectionId": "T2",
  "question": "这道工序什么时候结束？"
}
```

| 字段 | 规则 |
| --- | --- |
| `siteId`、`runId` | 必填，使用当前页面实际展示的授权厂区和具体批次。 |
| `question` | 必填，1–500 个字符，不能全为空白。按原话发送，不在前端补写零件号或替换指代。 |
| `previousRunId` | Ocean 从历史表取得的直接前一批编号，首批传 `null`。近期接口省略时按缓存排序查找前一批，可能跳过未同步的版本。 |
| `selectionId` | 可选，等于选中行的 `tasks[].task_id`。模型可根据问题查询该行或关联的零件、设备、工序、业务单，也可以查整批。没有选中行时省略。 |
| `taskId` | 兼容旧调用，将查询限定到一项任务。与 `selectionId` 互斥。 |
| `conversationId` | 可选，使用与 `runId` 相同的字符范围。Ocean 服务端将已认证用户 ID、厂区、批次和前端随机 UUID v4 组合后做 SHA-256 摘要，只把摘要传给 Copilot。省略时按单轮在线问答处理。 |

在同一批次连续提问时复用内部 `conversationId`，不上传历史消息。每轮都重新校验厂区和快照。服务端在内存中保存有限的结构化上下文，多个候选对象无法唯一定位时会要求澄清。会话生命周期及外发字段见 [Ocean 接入说明](ocean.md)。

成功响应含 `answer` 和 `source`，后者包含 `siteName`、`runId`、`asOf` 和来源说明 `source`。结果可另含 `columns`、`rows` 和 `followups`。明细每页最多 30 行，行内各值以字符串返回。对表格的追问按已显示页面的行序定位。问题原文可能包含用户键入的敏感信息，请先确认允许的外发范围。

### 历史回查

近期查询找不到当前批次，或缓存中的前一批与 `previousRunId` 不符时返回 404。Ocean 从数据库取该用户有权查看的确切快照，用独立的厂区 `historyToken` 调用 `POST /api/ask-history`。沿用相同的原问题、会话摘要和选中行。`current` 和 `prior` 各自遵循完整的 `POST /api/runs` 结构，须属于同一厂区且批次号对应。历史接口必须明确提供 `previousRunId`，首批传 `previousRunId: null` 和 `prior: null`。

```js
// 沿用授权后的近期查询正文。未选行时 selectionId 为 undefined，JSON 序列化时省略。
const query = { siteId, runId, previousRunId, question, conversationId, selectionId }
const historyBody = {
  ...query,
  current: db.read(siteId, runId),
  prior: previousRunId === null ? null : db.read(siteId, previousRunId),
}
```

返回格式与 `/api/ask` 一致。旧快照仅用于当次查询，不替换近期缓存。快照摘要由批次时间、来源和规范化排程内容计算。相同批次从缓存转入历史回查时，保持这些内容一致才能继续原会话。Ocean 与 Copilot 应为同一厂区配置一致的 ID 和名称，客户端会校验返回的厂区名与批次号。

### 查询失败时如何处理

| HTTP | 含义和处理 |
| --- | --- |
| 400 | 检查字段格式、历史快照顺序，或是否同时传入了 `taskId` 与 `selectionId`。可选字段没有值时应省略。 |
| 401、403 | 检查登录权限、口令角色和厂区授权。 |
| 404 | 近期查询缺失时可按上文回查，历史表也缺失则报告原批次不可用。 |
| 409 | 同一会话还有问题未处理完，等待本轮结束。 |
| 413 | 近期问答正文上限 8 KiB，批次推送默认 32 MiB，历史回查上限为推送的两倍。独立服务通过 `APS_MAX_MB` 配置推送上限。 |
| 422 | `selectionId` 或 `taskId` 在当前批次中不存在，刷新当前明细并重选。 |
| 429 | 已达到并发或缓存容量限制，稍后再试。默认全局 40 个问答、每厂 5 个。 |
| 502、503 | 检查服务连通性、DeepSeek 配置和接口可用性。问答失败不影响已提交的排产结果。 |
