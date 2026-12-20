# APS-Copilot 适配指南

**工作仓库是 [Chi-berry/aps-copilot](https://github.com/Chi-berry/aps-copilot)。** 克隆这一个仓库即可运行 Mini、Ocean 演示和独立 API 服务。先读根目录的 [AGENTS.md](../AGENTS.md)，再根据任务选择下文的入口。

## 可直接发给接手 Agent 的任务模板

复制下面这段，填写方括号中的内容。涉及公司接口时，用字段说明和合成样例描述需求。

```text
请在 https://github.com/Chi-berry/aps-copilot 上完成以下适配。
先读 AGENTS.md 和 docs/agent-handoff.md，再核对当前分支、已有改动和相关实现。

目标用户和操作：[谁在什么页面，完成什么事情]
接入位置：[前端组件、业务后端、排产结果、查询能力或部署环境]
输入与约定：[字段、单位、时区、稳定标识、权限范围，附合成样例]
预期结果：[说明计算口径和一条能人工核对的结果]
异常情况：[缺字段、无权限、对象不唯一或接口失败时怎样处理]
保持不变：[原有接口、业务口径、资源预算或其他兼容要求]

先说明会影响哪些模块，再完成实现和验证。缺少现场契约时，标明假设，
先用合成数据实现可替换的适配层，说明仍需现场核验的部分。
业务问答使用真实在线模型，保留只读权限和来源核对，禁止按题面写答案。
交付时列出改动、运行步骤、验证证据、遗留风险和回退方法。
```

## 上游、应用和模型分别负责什么

| 名称 | 职责 | 何时需要看 |
| --- | --- | --- |
| [DeepSeek Harness 上游](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4) | 提供基于 Cordis 的插件、AgentLoop、Session 和工具执行机制 | 排查运行时行为或评估框架升级时，对照[上游架构](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/architecture.zh.md) |
| APS-Copilot 本仓库 | 装配 dsh，管理厂区、批次、会话、查询、权限和页面 | 日常适配的主要改动位置 |
| DeepSeek 在线 API | 理解自然语言，选取结构化操作和参数，按需组织已有结果的解释 | 调试工具选择、模型请求、字段占位符和异常处理 |

这里的“上游”指框架源码的来源。直接克隆本项目时，`origin` 指向 `Chi-berry/aps-copilot`，本地 `main` 通常跟踪 `origin/main`。分别用 `git remote -v` 和 `git branch -vv` 核实。运行应用无需添加名为 `upstream` 的 Git 远端。

[package.json](../package.json) 和 [package-lock.json](../package-lock.json) 固定了 npm 依赖。当前 dsh 核心包版本为 `0.3.0-rc.4`，Cordis 为 `4.2.1`。单独克隆并修改框架源码不会改变本项目加载的 npm 包。升级时核对锁文件、插件接口和会话释放行为。

## 先选对运行入口

新克隆使用 Node.js 24+，在项目根目录运行 `npm ci --ignore-scripts`。按 [README](../README.md) 配置 `DEEPSEEK_API_KEY`，Windows 也可用 `npm run key` 隐藏输入。模型请求会计费。`--synthetic` 只选择合成工单，问答仍调用在线模型。

| 要做的事 | 命令 | 能观察到什么 |
| --- | --- | --- |
| 验证业务查询和连续追问 | `npm run mini:stats -- --synthetic` | `trace.tool` 是模型选的操作，`trace.action` 是本地解析后的动作。还可查看历史轮次、行号、排序参数和内存 |
| 看一轮 dsh 执行过程 | `npm run trace -- --synthetic "本次排产概况"` | 一次工具调用和 Session 事件顺序。多轮追问用 Mini |
| 调整桌宠和页面交互 | `npm run demo -- --synthetic` | [本机 Ocean](http://127.0.0.1:3090/ocean/)，两个模拟厂区、模拟 HTTPS AS、历史和最新结果。需要 OpenSSL |
| 验证外部系统接入 | 首次按 [README](../README.md) 初始化厂区，再执行 `npm start` | 默认提供 `127.0.0.1:3088` 内部 API 和 SQLite 近期缓存。数据由业务后端推送 |

已配置 `APS_SAMPLE_PATH` 或 `.local/trial.json` 时，省略 `--synthetic` 的 Mini、trace 和 Ocean 演示会读取指定文件。Ocean 此时只展示一批内存快照，无法验证重新排产、跨批比较或历史回查。`npm start` 使用独立服务配置。详见 [Mini 数据源选择](mini.md)。

## 跟一条问题定位改动

以用户在排产明细页选中任务后询问其设备为例。

1. [桌宠组件](../ocean/web/copilot.js) 从 `setContext` 获取行信息，向 `POST /ocean/api/ask` 提交问题、厂区、批次、会话和可选的 `selectionId`。
2. [Ocean 网关](../ocean/gateway.js) 使用可信登录态校验厂区，`conversationFor` 结合用户、厂区、批次和前端会话标识派生内部会话。[服务客户端](../ocean/client.js) 选取厂区令牌，携带历史表确认的上一批编号。
3. [HTTP 层](../src/http.js) 再次鉴权，选定快照并检查任务归属。[Conversations.ask](../src/chat.js) 取得该会话可用的历史摘要，调用 [排产 Agent](../src/agent.js)。
4. [dsh 宿主](../src/dsh.js) 的 `PlannerAdapter` 调用 [plannerFor](../src/planner.js) 和 [planWithFlash](../src/deepseek.js)。代码中的 `provider: 'local'` 指注册在进程内的适配器。正常业务问答仍通过网络请求 `deepseek-flash`。
5. 模型可以选择 `selected_record` 并指定 `machine`。本地程序从选中任务恢复设备 ID。dsh 调用注册的只读工具 `query_schedule`，[answerFor](../src/queries.js) 在授权快照中查询。[上下文模块](../src/context.js) 保留本页可引用的对象，接口附上数据来源。

**遇到答非所问时**，先看模型是否有合适的操作可选，再看解码和对象引用，最后核对数据和统计。模型侧的 `rank_schedule`、`follow_up` 等操作都由应用转换为 `query_schedule` 的参数。只改提示词无法补齐缺失的数据字段或计算能力。

## 按适配目标动手

### A. 把桌宠挂到已有页面

- 将 `ocean/web/` 中的 `copilot.js`、`copilot.css` 和 `pet.svg` 一起接入宿主，保留相对路径。按 [Ocean 接入示例](ocean.md) 调用 `mountCopilot({ ask })`，复用原系统的登录态和请求库。`public/` 是独立调试页。
- 页面加载和选中行变化时调用 `bot.setContext(...)`，切换范围前用 `bot.setContext(null)` 取消旧请求，离开页面调用 `bot.destroy()`。行的 `taskId` 对应排程里的 `task_id`，不能使用表格行号代替。
- 组件把选中行作为 `selectionId` 发送，允许用户转问关联对象或整批概况。内部接口的 `taskId` 强制单任务查询，两个参数互斥。验收时切换批次并让旧请求晚到，检查回答、来源和对话均属于新范围。

### B. 适配真实排程结果与权限

优先在业务后端将外部字段转换为[标准结果样例](../examples/schedule.json)。示例里的 [AS](../ocean/as.js)、[数据库](../ocean/db.js) 和 [演示身份](../ocean/demo.js) 用于演示流程。现场沿用已有排产调用和登录系统。

| 要核对的内容 | 当前契约与常见错误 |
| --- | --- |
| 业务主键 | `siteId + runId` 唯一确定批次。`record_id` 区分同号零件，`task_id` 在批内唯一，跨批对比要求同一任务的 ID 稳定 |
| 时间和索引 | `asOf` 表示批次时间，`base_time` 是厂区本地时间基准。`start_ms`、`end_ms`、`due_ms` 都是相对基准的整数毫秒。`machine` 和 `group` 是从 0 开始的数组下标，外部 ID 需要先映射 |
| 业务口径 | 零件计划完工取该记录的最大任务结束时间。交付组按业务单和交期划分，整组最后一项任务结束才算齐套，严格晚于交期才算预计延期 |
| 新增字段 | [normalizePlan](../src/schedule.js) 只保留明确映射的字段。核对新旧快照、缺失值、单位和历史回查。新增字段会影响规范化结果及其摘要时，先设计旧批次兼容方案 |

历史记录和最新值事务提交后，业务后端用 `pushToken` 调 `POST /api/runs`。同一批次重试要保持时间、来源和规范化结果一致，内容冲突返回 409。同步失败应保留已提交的业务结果。[ScheduleStore](../src/store.js) 默认每厂保留最近 5 批。

问答用 `readToken` 调 `POST /api/ask`。从历史表取真实的 `previousRunId`，首批传 `null`。近期缓存返回 404 且具有历史权限时，用 `historyToken` 调 `POST /api/ask-history`，提供确切的当前批和前一批。不能静默改查最新批。完整字段和响应见[推送与查询契约](push.md)。

**现场权限和外发范围需要单独核对。** 示例实现厂区级隔离。若现场还按订单或车间限权，查询、统计和历史回查都要在授权数据集内执行。浏览器不持有模型密钥或厂区令牌。正式服务默认发送本轮问题原文和查询结构。仅将 `source` 写成 `trial` 不会启用编号替换。本机文件模式的 `privateData` 也只能遮盖部分标识，自由文本仍可能外发。

### C. 增加查询能力或修复追问

例如要按设备比较不同零件记录数，先约定同一记录在同一设备上的多项任务只计一次。现有任务数排名无法直接代表这个数。下面是扩展示例。

1. 在 [deepseek.js](../src/deepseek.js) 扩展可选指标和参数校验。优先复用可组合的排序工具，明确适用对象。检查 [planner.js](../src/planner.js) 的引用和作用域校验。
2. 在 [agent.js](../src/agent.js) 同步 dsh 工具参数约束，在 [queries.js](../src/queries.js) 按设备及 `record_id` 去重，保留边界并列，确认空闲设备是否计入。若需要解释口径，再更新 [metrics.js](../src/metrics.js) 和 [context.js](../src/context.js)。
3. 为每个结果行保留稳定设备 ID。追问时用 `resolveTurn` 恢复当前结果页中的对象。不要把行号当作工序号，也不要通过新增问句正则替代模型决策。
4. 用合成数据制造可检测的差异。假设设备甲的 3 个任务都来自同一条零件记录，设备乙的 2 个任务分别来自两条记录。按任务数排，甲在前。按不同记录数排，乙在前。再换未用于开发的问法，核对模型参数、并列项和按行追问。

### D. 复用 dsh 或接入其他在线服务

只在需求涉及这些层时改动。移植到另一类只读业务，可以从 [createDsh](../src/dsh.js) 和 [createScheduleAgent](../src/agent.js) 入手。复用插件装配和每轮请求的释放机制，按新业务定义工具参数、`plan`、`query`、数据权限和历史引用。当前执行路径每轮只规划一次、执行一次工具。若要支持多步任务，先核对 `once`、`exec.concludeTurn()` 和结果提取方式。

如要接企业模型网关，先检查 [模型配置](../src/config.js)、[凭据加载](../src/deepseek-key.js) 和 [实际请求](../src/deepseek.js)。当前请求地址、模型 ID 和工具调用格式都在代码中定义。仅替换密钥无法切换服务。同步核对 Mini、Ocean 和 API 入口的提供方校验、超时、工具参数解码、外发字段和失败提示。凭据与访问地址由受控环境提供。

## 验收与交付

| 改动范围 | 验收方式 |
| --- | --- |
| 模型、查询、上下文 | `npm test` 覆盖对话和模型交互。用 `mini:stats` 对照工具参数、真实执行动作和手算结果。排名、分页及新功能另加针对性用例 |
| 身份、缓存、推送 | `npm run test:api`。确认跨厂拒绝、重试幂等、无效批次和历史回查。用例按名称筛选，新增测试要确认实际执行 |
| 网关、桌宠 | `npm run test:ocean` 加页面操作。核对选中行、切换厂区和批次、清空会话、无权访问和来源展示 |
| 部署与资源 | 对照[部署说明](deploy.md)和[内存说明](memory.md)。当前容器上限为服务 3 GiB、演示 1 GiB。全局 40、每厂 5 是在途问答上限，实际吞吐量需要测量。多副本部署还要处理进程内会话和本地 SQLite 的一致性 |

上述问答测试会调用官方模型。只有文档变动时检查链接、命令和代码引用即可。接口联通、健康检查成功和模型正确选择工具要分别验证。没有真实调用证据时，写清未验证项。

交付说明应让下一位维护者能复现结果。附上改动入口、运行命令、合成数据的预期值和实测值、未覆盖条件，以及需要现场确认的字段与权限。把失败问法留在回归测试中，避免在公开提交或日志中包含真实业务内容。
