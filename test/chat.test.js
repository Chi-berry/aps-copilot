// 真实模型回归。只读取项目的合成数据，外发提问，使用账户额度。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createScheduleAgent } from '../src/agent.js'
import { Conversations } from '../src/chat.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { normalizePlan } from '../src/schedule.js'

const model = deepseekModel(process.env, true)
const example = () => JSON.parse(readFileSync(new URL('../examples/schedule.json', import.meta.url)))
async function dialog(t, data = example(), options) {
  const runtime = await createScheduleAgent()
  const chat = new Conversations(options)
  const plan = normalizePlan(data)
  t.after(() => { chat.clear(); return runtime.close() })
  const ask = async (question, key = 'session') => {
    let trace
    const result = await chat.ask(runtime, { key, snapshot: { plan }, model, question, onTrace: x => { trace = x } })
    assert.equal(trace.model, 'deepseek-flash', '这次提问没有模型决策')
    assert.notEqual(trace.tool, 'invalid')
    assert.doesNotMatch(result.answer, /未通过字段校验/)
    t.diagnostic(JSON.stringify({ question, trace, answer: result.answer }))
    return { ...result, trace }
  }
  return { ask, chat, runtime }
}

test('DeepSeek 联网 · 原对话回归，必须实际生成解释，按表格核对所有工序', async t => {
  const { ask, runtime } = await dialog(t)
  assert.match((await ask('本次概况')).answer, /2 个交付组/)
  const original = await ask('零件记录是什么？】')
  assert.match(original.answer, /record_id/)
  const brief = await ask('我还不大理解你这个回答？翻译成一句话能说明白的版本')
  assert.equal(brief.trace.tool, 'explain_result')
  assert.equal(brief.trace.generated, true)
  assert.notEqual(brief.answer, original.answer)
  assert.match(brief.answer, /零件/)
  assert.match(brief.answer, /3|7/)
  assert.doesNotMatch(brief.answer, /[{}]|record_id/)
  const stages = await ask('三条零件记录是对应三个工序吗？')
  assert.match(stages.answer, /3 条零件记录.*3 种工序.*7 项工序任务/)
  assert.deepEqual(stages.rows.map(row => row.at(-1)), ['3', '2', '2'])
  const delivery = await ask('按期交付的是哪一组')
  assert.equal(delivery.rows[0][0], 'SO-1002')
  const due = await ask('它的交期是什么时候？')
  assert.match(due.answer, /20:00/)
  assert.equal(due.trace.offset, 1)
  assert.deepEqual(runtime.stats(), { requests: 0, agents: 0, sessions: 0 })
})

test('DeepSeek 联网 · 同一句追问在不同会话中绑定不同的零件和工序', async t => {
  const { ask } = await dialog(t)
  const follow = '就看刚才收尾的那个料号，第 2 道安排在哪台机子上？我要开工和收工两个时间。'
  const [a, b] = await Promise.all([ask('列出预计延期的交付组', 'A'), ask('列出预计按期的交付组', 'B')])
  assert.equal(a.rows[0][0], 'SO-1001')
  assert.equal(b.rows[0][0], 'SO-1002')
  const [left, right] = await Promise.all([ask(follow, 'A'), ask(follow, 'B')])
  for (const result of [left, right]) {
    assert.equal(result.trace.tool, 'follow_up')
    assert.equal(result.trace.stage, 2)
  }
  assert.deepEqual(left.rows, [['AX-101', '2', 'EDM', '放电机-02', '2026-12-18 11:00:00', '2026-12-18 17:00:00']])
  assert.deepEqual(right.rows, [['BX-201', '2', 'QC', '检测台-03', '2026-12-18 16:00:00', '2026-12-18 17:00:00']])
})

test('DeepSeek 联网 · 显示行号不能因去重而变化，历史非唯一时不得猜测', async t => {
  const data = example()
  data.tasks[3].part_code = data.tasks[4].part_code = 'AX-101'
  const { ask } = await dialog(t, data)
  const stages = await ask('零件记录对应哪些工序？')
  assert.deepEqual(stages.rows.map(row => row[0]), ['AX-101', 'AX-101', 'BX-201'])
  const second = await ask('第二条记录对应的零件的完整加工路线呢？')
  assert.match(second.answer, /不能确定/)
  assert.equal(second.rows, undefined)
  const third = await ask('改看表格第三行的零件，列出它的加工明细。')
  assert.equal(third.trace.row, 3)
  assert.equal(third.rows[0][0], 'BX-201')
})

test('DeepSeek 联网 · 同时收尾的零件有多个时不能猜测一个，清除后不允许旧引用', async t => {
  const input = example()
  input.tasks[4].end_ms = input.tasks[2].end_ms
  const { ask, chat } = await dialog(t, input)
  const late = await ask('预计延期的交付组有哪些？')
  assert.equal(late.rows.length, 1)
  const tied = await ask('查刚才那组最晚完工零件的工序明细')
  assert.equal(tied.rows, undefined)
  assert.match(tied.answer, /不能确定/)
  chat.clear()
  const reset = await ask('查上轮提到的那笔单子的交期')
  assert.equal(reset.trace.history, 0)
  assert.equal(reset.rows, undefined)
})

test('DeepSeek 联网 · 声明的优先级、容量、过期和并发释放', async t => {
  const { ask, chat } = await dialog(t, example(), { limit: 1, idle: 200 })
  const active = ask('零件 AX-101 的排产明细')
  await assert.rejects(ask('零件 AX-102 的排产明细'), { status: 409 })
  await assert.rejects(ask('零件 BX-201 的排产明细', 'other'), { status: 429 })
  await active
  assert.equal(chat.size, 1)
  const other = await ask('零件 BX-201 的排产明细', 'other')
  assert.equal(other.trace.history, 0)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(chat.size, 0)
  const expired = await ask('请接着查刚才那个零件的明细', 'other')
  assert.equal(expired.trace.history, 0)
  assert.equal(expired.rows, undefined)
})
