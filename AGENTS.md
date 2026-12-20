# APS-Copilot 开发指引

接手适配时先看[适配指南与任务模板](docs/agent-handoff.md)。本仓库包含 Ocean 桌宠、Copilot 服务和 Mini。它们共用 `src/` 下的查询和会话逻辑。上游 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 通过 npm 引入。业务适配在本仓库完成，无需修改上游源码或 `node_modules/`。

## 按任务定位

| 目标 | 先看 |
| --- | --- |
| 嵌入现有页面，连接登录态和权限 | `ocean/web/copilot.js`、`ocean/gateway.js`、`ocean/client.js`、[Ocean 接入](docs/ocean.md) |
| 适配排程结果、批次和历史表 | `src/schedule.js`、`src/http.js`、`src/store.js`、[推送契约](docs/push.md) |
| 新增查询、统计口径或多轮引用 | `src/deepseek.js`、`src/planner.js`、`src/agent.js`、`src/queries.js`、`src/context.js` |
| 理解 dsh 运行时或调整部署 | [调用链](docs/learning.md)、[内存与并发](docs/memory.md)、[部署](docs/deploy.md) |

## 问答与数据边界

- 使用真实 DeepSeek 在线验证问答。保留 API 错误信息，禁止在模型不可用时用本地规则冒充模型输出。用合成排产数据验证，避免在问题或日志中包含凭据和公司数据。
- 用户给的失败对话只作为回归样例。不得把题面、近义表达、预期答案或示例编号写进问答逻辑或模型指令来通过测试。
- 修改通用的上下文表示、业务工具、数据校验或权限逻辑。模型负责理解自然语言。业务计算要能追溯到所选批次，指代不清时要求澄清。
- 评价泛化能力时使用实现前未见的新问题。首次结果和修复后的复测分开报告，标明实际调用过的模型和本地执行的操作。
- 助手只读已授权的排产结果。保留用户、厂区、批次和会话隔离。区分计划时间、交期和实际报工，避免据计划推断现场进度或算法原因。
- 公开仓库只放合成样例。真实排程、接口原文、私有地址、凭据和本机路径留在受控环境。正式服务默认会外发当前问题原文，接入前核对数据边界。

## 验证和交付

新克隆使用 Node.js 24+ 和 `npm ci --ignore-scripts`。按改动范围选择 `npm test`、`npm run test:api`、`npm run test:ocean`。手动验证优先使用 `npm run mini:stats -- --synthetic`，仅数据为合成，模型仍在线。调用会产生费用。缺密钥或网络时如实列出未验证的环节。

交付时说明变更文件、字段与口径、实际验证结果和未决事项。涉及缓存格式或接口变更时交代旧数据兼容与回退方式。提交前检查 `git diff --cached`，保留其他人的在途修改。
