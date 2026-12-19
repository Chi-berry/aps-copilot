// 仅显式运行 npm run test:trial，真实联网。断言只输出布尔值或数量，不打印业务明细。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleAgent } from '../src/agent.js'
import { Conversations } from '../src/chat.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { stamp } from '../src/schedule.js'
import { singlePlan } from '../src/trial.js'

test('DeepSeek 联网 · 本机试排按记录排名、并列、追问和临时引用', async t => {
  const { plan, trial } = singlePlan([])
  assert.ok(trial, '请先配置本机历史试排文件。')
  const model = { ...deepseekModel(process.env, true), privateData: true }
  const runtime = await createScheduleAgent()
  const chat = new Conversations()
  const send = globalThis.fetch
  const sample = plan.tasks[0]
  let calls = 0
  t.after(() => { globalThis.fetch = send; chat.clear(); return runtime.close() })
  globalThis.fetch = async (url, options) => {
    assert.ok(url === 'https://api.deepseek.com/chat/completions')
    const { messages } = JSON.parse(options.body)
    const text = messages.at(-1).content.toUpperCase()
    for (const value of [sample.part, sample.id, sample.record, plan.groups[sample.group].business]) {
      if (value.length >= 5) assert.ok(!text.includes(value.toUpperCase()), '模型请求含原始标识')
    }
    calls++
    return send(url, options)
  }
  async function ask(question, key = 'ranking', extra = {}) {
    const before = calls
    let trace
    const result = await chat.ask(runtime, {
      key, question, snapshot: { plan, ...extra }, model, onTrace: info => { trace = info },
    })
    assert.equal(calls, before + 1)
    assert.equal(trace.model, 'deepseek-flash')
    return { ...result, trace }
  }

  // 独立从末任务倒推期望集合，不复用查询层的排序逻辑。
  const last = plan.tasks.reduce((end, task) => Math.max(end, task.end), -Infinity)
  const expected = new Set(plan.tasks.filter(task => task.end === last).map(task => task.record))
  let record
  for (const question of ['哪一个零件最晚交付', '全部订单中哪一个零件最晚交付']) {
    const { trace, columns, rows } = await ask(question)
    assert.equal(trace.tool, 'rank_schedule')
    assert.deepEqual([trace.entity, trace.metric, trace.order, trace.limit], ['part', 'finish', 'desc', 1])
    assert.equal(rows.length, Math.min(expected.size, 30))
    const keys = rows.map(row => row[columns.indexOf('记录 ID')])
    assert.ok(keys.every(key => expected.has(key)) && new Set(keys).size === rows.length)
    assert.ok(rows.every(row => row[columns.indexOf('计划完工')] === stamp(last)))
    record = keys[0]
  }
  const follow = await ask('第一行对应的零件有哪些工序？')
  assert.equal(follow.trace.tool, 'follow_up')
  assert.equal(follow.trace.action, 'record')
  const tasks = plan.tasks.filter(task => task.record === record)
  assert.equal(follow.rows.length, Math.min(tasks.length, 30))
  assert.ok(follow.rows.every(row => tasks.some(task => row.includes(task.part) && row.includes(stamp(task.end)))))

  // 用本机已有的键核对本轮引用，外发前再次检查原始键，不能用回放响应代替模型。
  const lookup = await ask('查询零件 ' + sample.part + ' 的排产明细', 'by-part')
  assert.equal(lookup.trace.tool, 'lookup_record')
  assert.ok(lookup.rows.some(row => row.includes(sample.part)))
  const selected = await ask('这道工序何时结束？', 'selection', { selection: sample })
  assert.equal(selected.trace.tool, 'selected_record')
  assert.ok(selected.rows.length === 1 && selected.rows[0].includes(stamp(sample.end)))
  t.diagnostic('在线调用 ' + calls + ' 次，最晚计划完工并列 ' + expected.size + ' 条零件记录。')
})
