import { createDsh } from './dsh.js'

const kinds = ['summary', 'metric', 'partStages', 'restate', 'clarify', 'rank', 'record', 'batchGroup',
  'ontime', 'late', 'machines', 'compare', 'part', 'machine', 'group', 'process', 'task', 'refuse', 'help']
const strings = { type: 'array', items: { type: 'string' } }

const scheduleTool = {
  name: 'query_schedule',
  description: '只读查询当前厂区选定的排产快照',
  parameters: {
    intent: {
      type: 'object', required: true, additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, enum: kinds },
        value: { type: 'string' },
        wording: { type: 'string' },
        stage: { type: 'number' },
        entity: { type: 'string', enum: ['part', 'group', 'task', 'machine'] },
        metric: { type: 'string', enum: ['start', 'finish', 'due', 'delay', 'count'] },
        order: { type: 'string', enum: ['asc', 'desc'] },
        limit: { type: 'number' },
      },
    },
  },
  output: {
    schema: {
      type: 'object', additionalProperties: false,
      properties: {
        answer: { type: 'string', required: true },
        columns: strings,
        rows: { type: 'array', items: strings },
        followups: strings,
      },
    },
    presentationMeta: (_args, result) => result,
    render: () => [{ type: 'text', text: '查询完成' }],
  },
}

export async function createScheduleAgent() {
  const runtime = await createDsh({
    persona: 'APS-Copilot 仅通过只读工具查询排产数据。',
    tool: scheduleTool,
  })
  return {
    ...runtime,
    run({ question, plan, query, onTrace }) {
      return runtime.run({
        question, onTrace,
        plan: async (text, signal) => ({ intent: await plan(text, signal) }),
        query: ({ intent }) => query(intent),
      })
    },
  }
}

// 一次性脚本入口。常驻服务调用 createScheduleAgent() 复用同一组插件。
export async function runAgent(request) {
  const runtime = await createScheduleAgent()
  try { return await runtime.run(request) }
  finally { await runtime.close() }
}
