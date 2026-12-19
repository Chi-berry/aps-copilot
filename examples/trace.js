import { runAgent } from '../src/agent.js'
import { singlePlan } from '../src/trial.js'
import { answerFor } from '../src/queries.js'
import { plannerFor } from '../src/planner.js'
import { deepseekModel } from '../src/deepseek-key.js'

const args = process.argv.slice(2)
const { plan, trial } = singlePlan(args)
const question = args.filter(a => a !== '--synthetic').join(' ') || '本次排产概况'
const classify = plannerFor(plan, { ...deepseekModel(process.env, true), privateData: trial })
console.log('DeepSeek 在线追踪 · 当前问题将发送到官方 API')
console.log('1. 数据来源', trial ? '本机历史试排' : '内置演示数据', plan.tasks.length, '项任务')
const result = await runAgent({
  question,
  async plan(text, signal) {
    const intent = await classify(text, signal)
    console.log('2. PlannerAdapter 选择查询', intent.kind)
    return intent
  },
  query(intent) {
    console.log('3. dsh 已校验工具参数，开始执行 query_schedule')
    return answerFor({ plan }, question, intent)
  },
  onTrace(events) {
    console.log('4. 本轮实际 Session 事件顺序\n' + events.join(' → '))
  },
})
console.log('5. 工具结果\n' + result.answer)
if (result.rows) console.table(result.rows.map(row =>
  Object.fromEntries(result.columns.map((column, i) => [column, row[i]]))))
