# 把浮窗接入现有 Ocean

示例使用两个厂区、合成工单和独立 HTTPS 监听端口模拟排产。**问答使用真实的 DeepSeek 在线接口**，调用会消耗 API 额度。接入已有系统时可以分三部分移植。

| 已有系统 | 参考文件 | 需要替换的内容 |
| --- | --- | --- |
| Ocean 前端明细页 | [组件](../ocean/web/copilot.js) 和 [调用示例](../ocean/web/ocean.js) | 接入当前厂区、批次和选中行，复用已有请求库 |
| Ocean 的 K8s 服务 | [网关](../ocean/gateway.js) 和 [内部客户端](../ocean/client.js) | 复用用户登录态和数据权限，按厂区读取服务凭据 |
| 排产最新表和历史表 | [模拟数据访问层](../ocean/db.js) 和 [字段标准化](../src/schedule.js) | 映射真实表名、批次键、时间单位和设备标识 |

AS 的请求格式、返回格式、认证方式和数据库表名均为模拟约定。公司已有排产能力时，原有从数据库取数、调用 AS 和落库的实现可以保留。只需在结果提交后增加一次同步，并增加一个问答接口。

## 运行演示

本机需要 Node.js 24 或更高版本，以及用于生成临时 AS 证书的 OpenSSL 1.1.1+（Windows 可用 Git for Windows）。在项目根目录用 `npm ci` 安装依赖。Windows 本机可用 `npm run key` 在终端保存当前用户的密钥，也可以通过环境变量 `DEEPSEEK_API_KEY` 注入。环境变量优先。随后运行 `npm run demo`，打开 [Ocean 模拟排产页](http://127.0.0.1:3090/ocean/)。

Docker 演示需要将 `DEEPSEEK_API_KEY` 注入 Compose 环境，再运行 `docker compose -f compose.demo.yaml up --build`。容器监听 `0.0.0.0:3090`，仅发布到宿主机的 `127.0.0.1:3090`。演示使用固定模拟登录，不要把此端口直接暴露给其他用户。

未配置有效格式的密钥时启动会报错。排产入库、同步和加载明细都不会调用模型。正常问答把问题原文和历史查询结构发给 DeepSeek，模型选择只读工具，Copilot 在本地查询指定批次。模型也可以用字段占位符重述上一轮结果，由服务端校验并填入实际数值。模型不可用时会提示错误，已加载的排产明细仍可查看。

**问题原文可能含有业务数据。** 用户键入的编号和点击快捷提问时生成的问题文本都会外发。历史查询结构包含主题、指标定义、结果行数、可引用对象的类型及唯一性、可用字段名。排产快照、表格各行的实际值和历史问答全文不会作为历史上下文发给模型。接入公司数据前先确认允许外发的信息范围。

## 链路

```mermaid
sequenceDiagram
    participant UI as Ocean 排产明细 + 桌宠
    participant API as Ocean 业务服务
    participant DB as 业务数据库
    participant AS as AS 排产服务
    participant Agent as APS-Copilot
    participant Model as DeepSeek
    UI->>API: 发起排产
    API->>DB: 查询本厂工单与设备
    API->>AS: HTTPS 提交输入
    AS-->>API: 排程结果
    API->>DB: 同一事务追加历史、更新最新值
    DB-->>API: 提交成功
    API->>Agent: 推送已提交的批次
    API-->>UI: 批次号与同步状态
    UI->>API: 加载该批次的明细
    API-->>UI: 任务表和交付组统计
    UI->>API: 提交原问题、厂区、批次、会话及可选的任务号
    API->>DB: 核实本批与上一批编号
    API->>Agent: 按指定批次提问
    opt 最近缓存缺失或上一批不匹配
        Agent-->>API: 404
        API->>DB: 按授权厂区读取对应历史
        API->>Agent: 临时查询历史快照
    end
    Agent->>Model: 发送问题和可用的历史查询结构
    Model-->>Agent: 选择工具及参数
    Agent->>Agent: 校验参数，按授权快照取数或重述
    Agent-->>API: 只读工具结果与来源
    API-->>UI: 原页面浮窗展示
```

实际系统即使由前端接收 AS 结果再调 Ocean 的保存接口，也应在**保存事务提交成功后**触发同步。若提前同步，用户可能问到一份后来保存失败的排程。不要让浏览器持有 AS 或 Copilot 服务密钥。

## 1. 复制前端组件

从 `ocean/web/` 一起复制 `copilot.js`、`copilot.css`、`pet.svg`，保留三者的相对位置。组件使用自定义元素和 Shadow DOM，不要求 Vue 或 React，也不需要 iframe。保留原有登录流程。下面的 `oceanRequest` 代表现有 Ocean 请求函数，应处理登录态、CSRF、JSON 解析和 HTTP 错误。

```js
import { mountCopilot } from './copilot.js'

const bot = mountCopilot({
  ask: (body, signal) => oceanRequest('/ocean/api/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }),
})

function onSelectionChange(userId, site, run, row) {
  bot.setContext({
    userId,
    siteId: site.id, siteName: site.name,
    runId: run.id, asOf: run.asOf, source: '已发布计划',
    taskId: row?.taskId, partCode: row?.partCode, process: row?.process,
    stage: row?.stage, machineName: row?.machineName, orderId: row?.orderId,
  })
}
```

- 页面挂载时创建一次组件。切换厂区或批次前调用 `bot.setContext(null)`，数据加载完成再设置新上下文。相同厂区内也要传具体批次号，不能只传“最新”。
- 选中或取消选中任务时调用 `onSelectionChange`。行末的“问助手”还会执行 `bot.open()`。组件上下文的 `userId` 只用于检测页面登录用户变化，不随提问发送。卸载路由或注销时调用 `bot.destroy()`。
- 收起再打开保留对话。更换用户、厂区、批次、选中行或点击“清空”时，组件取消未完成的请求，清除可见问答并更换会话标识。浮窗最多显示 20 轮。清空按钮不会删除服务器上的旧摘要，它们按会话过期策略淘汰。
- 如果存在固定页脚，可在宿主样式里给 `ocean-aps-copilot` 设置 `--aps-copilot-bottom`、`--aps-copilot-right`、`--aps-copilot-z-index`。

### 选中行如何参与问答

浮窗把用户原话直接写入 `question`。有选中行时，组件把 `setContext` 中的 `taskId` 作为 **`selectionId`** 发送给 Ocean。它应对应推送数据里的 `tasks[].task_id`。以下示例沿用[推送样例](push.md#可以直接运行的样例)的厂区和批次，实际接入时从当前页面读取，UUID 由浮窗实例随机生成。

```http
POST /ocean/api/ask HTTP/1.1
Content-Type: application/json

{
  "siteId": "check",
  "runId": "demo-01",
  "conversationId": "78bcad02-a93b-41c0-8b85-2e3c417c37da",
  "selectionId": "T2",
  "question": "这道工序什么时候结束？"
}
```

选中任务后，问“这道工序什么时候结束？”可以查询本行，问“这台设备还排了什么？”可以查询关联设备，问“本次排产概况”仍可查整批。未选行时省略 `selectionId`，可在同一会话里引用先前结果。多个对象无法唯一确定时，补充表格行号或完整编号。前端没有稳定任务号时，不要用行号或工序序号冒充任务号。

内部接口的 `taskId` 是旧版显式单任务查询参数。`selectionId` 和 `taskId` 不能同时发送。校验规则和返回字段见 [查询接口](push.md#查询接口)。

## 2. 在 Ocean 后端接管授权

[createOcean](../ocean/gateway.js) 用 `identify(req)` 表示已验证的 Ocean 用户及其权限。演示入口固定提供两个模拟厂区和排产权限。公司服务用真实会话替换它，分别核验查看排产和发起排产的权限。用户能看的数据若还按车间、客户或订单区分，必须对问答应用同等过滤。示例只实现了厂区级隔离。

```text
POST /ocean/api/ask
    当前用户 = 由已验证的登录态取得
    若厂区不在用户授权范围，返回 403
    用登录用户、厂区、批次和浮窗 UUID 派生内部会话标识
    从历史表查找 (厂区, 批次) 及它的直接前一批
    传递原问题、内部会话标识和可选的 selectionId
    检查 Copilot 返回的厂区和批次
    只返回业务答案、表格、追问和来源
```

服务端选择厂区对应的 `readToken`、`pushToken`、`historyToken`。配置从密钥管理系统注入，浏览器不可见。`allReadToken` 仅为旧版管理功能保留，普通用户链路不需要它。

`conversationFor` 从登录态取得可信的 `user.id`，将 `[user.id, siteId, runId, conversationId]` 序列化为 JSON 并计算 SHA-256。发给 Copilot 的 `conversationId` 是 64 位小写十六进制摘要。请求正文中的用户 ID、聊天历史、摘要和令牌均不参与授权或会话恢复。缺少可信用户 ID 或前端未传会话标识时，按单轮在线查询处理。有可信用户 ID 但传入的标识不符合 UUID v4 格式时返回 400。

Copilot 在进程内按厂区、批次、快照摘要和内部会话标识保存结构化上下文。每个会话最多 10 轮、32 KiB，空闲 30 分钟后过期，单进程最多 1024 个会话，容量不足可提前淘汰。重启后需重新说明查询对象。多个 Copilot 副本之间不共享会话，部署多副本时应考虑按会话路由。

## 3. 对齐两张表

模拟库 `ocean.sqlite` 额外有一张 `work_input` 模拟排产输入。排产结果有两张表。

| 表 | 模拟字段 | 用法 |
| --- | --- | --- |
| `as_history` | `site, run_id, revision, as_of, stats, result` | 保留不可变的结果 JSON。按厂区与批次唯一，按 revision 找直接前一批 |
| `as_latest` | `site, run_id` | 每个厂区一条最新记录，外键指向对应的完整历史快照 |

若公司的最新值表保存完整明细，保留现有设计，读出稳定的版本号即可。若历史表只保存被替换的旧结果，先按厂区读取最新表和历史表，合并并按版本去重。确保用户查看的批次和助手查询的批次使用同一编号。不要用页面打开时间代替排程版本。

将结果转换成 [schema 1](push.md#字段和口径)。重点检查设备 ID 与数组下标、业务单与交期分组、绝对时间与相对毫秒、拆分任务的稳定 ID。AS 令牌、求解过程、日志、客户联系方式等不需要进入推送正文。

## 4. 缓存与异常

[Ocean 客户端](../ocean/client.js) 先用 `POST /api/ask` 查询 Copilot 的独立近期缓存，携带 `previousRunId`，首批传 `null`。当前批次缺失或相邻批次不匹配而返回 404 时，使用独立 `historyToken` 请求 `POST /api/ask-history`。两条路径沿用相同的问题、内部 `conversationId` 和可选的 `selectionId`。同一批次的时间、来源和规范化排程内容保持一致时，回查历史仍能延续原会话。历史快照不回写近期缓存。历史表缺失、无权访问和服务异常都有明确错误，不能改查其他批次。

演示每厂默认缓存 5 批。把 `APS_KEEP` 设成 2 再生成第 3 批，就能验证旧版本仍可查询。模拟服务对同厂并发排产返回 409，版本冲突时不会覆盖最新记录。

示例在提交后等待同步，最长 2.5 秒，失败显示“排产已保存、助手暂未同步”。生产可用已有事务消息或可靠队列异步投递，按同一批次号有限重试。问答时不会触发 AS 重新计算。演示没有实现多副本分布式互斥、持久化重试队列或真实单点登录。

## 5. 公司环境建议的接入顺序

1. 用模拟页验证组件与权限范围。
2. 选一个非生产厂区，把脱敏结果转换成 schema 1。对照原页面核对零件、工序、设备、时间和交期。
3. 在 Ocean 后端接入已提交批次的同步与只读问答。验证错误批次、跨厂请求、历史查询、AS 超时和助手不可用。
4. 在原页面挂载组件，小范围启用。保留前端开关，停用浮窗时原排产业务应能继续运行。
