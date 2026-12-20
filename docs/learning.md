# 用一次排产问答学习 dsh · APS-Copilot 0.6.0

先按 [Mini 运行说明](mini.md) 安装依赖并配置 DeepSeek 官方密钥。这里的交互、追踪和问答验收都使用真实在线模型，按调用计费。提问会发往官方接口，避免输入敏感信息。

## 先分清模型、dsh 和查询层各自做什么

在项目目录执行 `npm run trace`。这会读取和 Mini 相同的本地排程，向 DeepSeek V4.1 Flash 提交一条问题，打印本轮选出的意图类型、实际 Session 事件和工具结果。加 `--synthetic` 可明确选用[随附的单批排程](../examples/schedule.json)。

```sh
npm run trace -- --synthetic "AX-101 的 EDM 工序排在哪台设备？"
```

用排程原始数据核对这轮回答。AX-101 的 EDM 是第 2 道工序，在放电机-02 上计划 11 点开工、17 点结束。后续 QC 在 18 点结束。前者是单项任务的结束时间，后者才是整件的计划完工时间。

| 层次 | 负责的工作 | 去哪里看 |
| --- | --- | --- |
| DeepSeek | 理解当前问题，选择一次结构化操作，必要时为已有结果组织新的表达 | [src/deepseek.js](../src/deepseek.js) |
| 业务规划器 | 校验明确编号、解析历史或页面引用、限制查询范围 | [src/planner.js](../src/planner.js)、[src/context.js](../src/context.js) |
| dsh 宿主 | 管理会话、校验只读工具输入和输出、执行工具并结束本轮 | [src/dsh.js](../src/dsh.js)、[src/agent.js](../src/agent.js) |
| 本地排程 | 校验数据格式、查明细、计算指标、排序分页 | [src/schedule.js](../src/schedule.js)、[src/queries.js](../src/queries.js) |

这里有两层工具。模型选择的 `lookup_record`、`list_deliveries`、`follow_up` 等操作定义了它能表达的查询意图。dsh 实际只注册一个 `query_schedule`，负责把通过校验的意图交给当前请求绑定的只读查询。模型不能自行选择数据库、厂区或批次。

要跟踪一次全批排序，观察 `rank_schedule` 的 `entity`、`metric`、`order` 和 `limit`。模型只选择对象、指标、方向和名额。本机按记录 ID 合并同一零件的任务，取最晚的计划结束时间作为零件完工时间。`rank` 在分页前保留所有边界并列项。后续按表格行追问时，`resolveTurn` 在本地取回原记录 ID 或交付组下标，因此即使零件号重复也能追溯到具体记录。

## 跟踪单轮调用

在 [examples/trace.js](../examples/trace.js) 和以下位置设置断点。不要记录请求头、凭据或包含敏感内容的完整请求。

1. `createDsh` 使用 Cordis 装配共享服务，为本轮创建独立的 Agent 和 Session。`agent.followup` 投递消息，`agent.whenIdle()` 等待本轮处理结束。
2. `PlannerAdapter.stream` 从最后一条用户消息取出问题，按 `sessionId` 找到本轮的 `plan`。dsh 中的 `provider: 'local'` 是适配器注册名。沿 `plannerFor` 继续跟到 `planWithFlash`，可以看到正常提问调用官方 `deepseek-flash` 的位置。疑似密钥和明确越权的内容会在外发前拦截。
3. `planWithFlash` 要求模型返回单次工具调用。`decode` 根据本轮允许的操作校验名称、必填字段、类型和范围，拒绝多余字段。以开头的问题为例，查看模型是否选择了 `lookup_record`，以及最终意图是否指向零件 AX-101。模型生成的显式编号还要在本轮问题中完整出现。
4. 适配器将意图封装为 dsh 流式工具调用。dsh 再按 `query_schedule` 的参数定义校验。`execute(args, exec)` 用 `exec.agent.id` 找到这轮的 `query`。在 `queries.js` 的 `details` 中可看到整件完工时间先按记录计算，再按所问工序筛选展示的任务。
5. `exec.concludeTurn()` 让本轮在一次工具执行后结束。`render` 把执行状态写入会话，`presentationMeta` 保留通过输出校验的实际结果。宿主从 `tool/result` 中取回答案和表格，最后调用 `handle.dispose()` 释放本轮对象。普通查询不再发起一次模型调用润色数字。

`trace` 打印的是实际事件名。重点观察以下顺序。

```text
user/message → assistant/message → tool/call → tool/result → step/end → turn/end
```

`assistant/message` 里可以只有工具请求。业务人员看到的表格来自本机查询。遇到认证、限流或超时错误，检查模型调用状态，程序没有离线问答回退。

## 跟踪多轮对话

`trace` 每次只运行一轮。需要连续观察历史引用时，启动 [examples/mini.js](../examples/mini.js) 的交互模式。

```sh
npm run mini:stats
```

先问一个会返回表格的问题，再选表里的一行追问关联对象，或要求换种说法解释一个指标。可以自由组织问题。看每轮 `trace.tool` 和 `trace.action`，分辨模型选择的操作与本地实际执行的动作。`/clear` 清除上下文，`/exit` 退出。

### 从表格追问另一个业务事实

[chat.js](../src/chat.js) 的 `Conversations.ask` 在 dsh 会话之外保存简短摘要，最多 10 条、合计 32 KiB，空闲 30 分钟后释放。每次查询使用当前快照。请沿下面的调用链观察同一份结果的两种表示。

1. `answerFor` 排序、分页后通过 `capture` 把这一页的对象引用交给本地会话，最多 30 行。`summarize` 保存行号与实际标识的对应关系。同号零件有多条记录或同一业务单有多个交付组时，相关引用位置保留为空，其他行号不变。
2. `contextForModel` 提取主题、排序口径、相对轮次、当页行数、可引用类型及其唯一性、指标名和文字口径、可用字段占位符。模型能区分 `unique`、`multiple`、`ambiguous`。旧问题和回答原文、历史编号、表格和业务数值留在本机。本机试排会把当前问题里匹配到的业务标识换成临时引用，其他自由文本仍会发送。
3. 模型可用 `follow_up` 指向某轮结果。`offset=1` 表示最近一条已保存的摘要，`target` 表示对象类型。`row=2` 指当页第二行，`stage=2` 指排程中的第二道工序。两者含义不同。
4. `resolveTurn` 在本机恢复标识，再查所选计划。对象不唯一且没有明确行号、行号越界或该字段存在歧义时，需要澄清。查看统计中的 `history`、`offset`、`row`、`target`、`stage` 和 `action` 即可追踪这一步。未使用的可选字段会省略。

### 重新表达已有结果

[metrics.js](../src/metrics.js) 提供指标的文字口径。`factsFor` 在本地准备可用值。只有存在可用字段的历史摘要才会列入 `explain_result` 的候选来源。模型按本轮要求生成中文 `wording`，把 `{零件记录数}`、`{任务数}` 等可用字段放在合适位置。字段名允许模型知道有哪些事实可用，实际数值由本机提供。

`renderExplanation` 检查措辞不超过 360 个字符，含至少一个占位符，且所有占位符均来自该条摘要。它还会拦截直接写入的数字、字母编号及部分不合规字符。通过后，本地才代入原值。`generated=true` 表示这种动态表达已成功展示。`generated=false` 在普通查询中很常见，仍可通过 `model` 和 `tool` 查看模型参与的决策。字段校验能约束值的来源，无法保证每句话的逻辑都准确，核对时仍以原始表格和统计口径为准。

## 对照 Ocean 桌宠与上游源码

在完整版中，[ocean.js](../ocean/web/ocean.js) 的 `selectRow` 记录用户选中的任务。[桌宠组件](../ocean/web/copilot.js) 的 `#submit` 提交本轮问题、会话标识及可选的 `selectionId`，经过 `/ocean/api/ask`、[服务客户端](../ocean/client.js) 和 `/api/ask`。每次请求均由 [HTTP 层](../src/http.js) 验证厂区权限、批次和选中任务。模型可选择 `selected_record` 查询选中任务或关联对象，由本机解析实际编号。页面选中行与聊天结果的 `row` 是两个独立来源。

本项目使用 npm 安装的 DeepSeek Harness 核心包，未改上游源码。下面的路径以 [dsh-v0.3.0-rc.4](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4) 为基准，方便对照本项目锁定的 dsh 版本。要改接其他系统，请先看[适配指南](agent-handoff.md)。

| 宿主用到的服务 | 上游源码位置 |
| --- | --- |
| Cordis 上下文、插件依赖与卸载 | `docs/cordis-primer.zh.md`、`vendor/cordis/src/` |
| SessionStore、SessionData、SessionProjection | `packages/core/session-store/src/`、`packages/session/session-projection/src/` |
| SystemPrompt、LLM 适配器 | `packages/core/system-prompt/src/`、`packages/llm/llm/src/` |
| Tools、NativeToolRegistry、执行管道 | `packages/core/tools/src/`、`packages/core/tools/src/pipeline.ts` |
| AgentRegistry、AgentLoop、turn 和 step | `packages/core/agent/src/`、`packages/core/agent-loop/src/index.ts`、`packages/core/agent-loop/src/agent.ts` |

## 扩展练习

可以新增“计划中没有安排任务的设备”这一只读查询。先明确统计口径，用设备清单排除 `tasks[].machine` 引用过的设备下标。没有计划任务不能证明现场设备可用。

接着在 `deepseek.js` 的业务操作定义和解码逻辑、`agent.js` 的意图枚举、`queries.js` 的查询实现中接入新能力。需要支持后续引用时，为结果行提供设备 ID，并在 `context.js` 里登记主题对应的对象类型。用包含空闲设备的合成排程核对事实，再用不同业务表述检查模型选择的工具。无需修改 AgentLoop。

`npm test` 包含纯数据层校验和使用真实 DeepSeek 的合成问答验收，会产生多次 API 费用。运行前确认账户余额和网络。评估时同时检查工具选择、行号、字段值和口径，保留失败的问法便于定位问题。
