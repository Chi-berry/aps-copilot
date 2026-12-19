import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createScheduleAgent } from '../src/agent.js'
import { Conversations } from '../src/chat.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { normalizePlan } from '../src/schedule.js'

const plan = normalizePlan(JSON.parse(readFileSync(new URL('../examples/schedule.json', import.meta.url))))
const model = deepseekModel(process.env, true)

test('DeepSeek 联网 · 对照真实 API 调用和返回，核对上下文的边界与跨轮引用', async t => {
  const runtime = await createScheduleAgent()
  const chat = new Conversations()
  const calls = []
  const send = globalThis.fetch
  t.after(() => { globalThis.fetch = send; chat.clear(); return runtime.close() })
  // 仅观察请求正文和实际响应里的工具名称。原样发送，无录制回放，不保存凭据。
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(opts.redirect, 'error')
    const response = await send(url, opts)
    assert.ok(response.ok, 'DeepSeek HTTP ' + response.status)
    const raw = (await response.clone().json()).choices[0]
    assert.equal(raw.finish_reason, 'tool_calls')
    assert.equal(raw.message.tool_calls.length, 1)
    calls.push({ request: JSON.parse(opts.body), chosen: raw.message.tool_calls[0].function.name })
    return response
  }
  async function ask(question, key = 'window') {
    const before = calls.length
    let trace
    const result = await chat.ask(runtime, { key, question, model, snapshot: { plan }, onTrace: info => { trace = info } })
    assert.equal(calls.length, before + 1)
    const { request, chosen } = calls.at(-1)
    assert.equal(request.model, 'deepseek-flash')
    assert.equal(request.tool_choice, 'required')
    assert.equal(request.messages.at(-1).content, question)
    assert.equal(chosen, trace.tool)
    assert.equal(trace.model, request.model)
    return { trace, ...result }
  }
  const first = await ask('我在核对第一条，查 AX-102 的排产明细')
  assert.equal(first.rows[0][0], 'AX-102')
  const second = await ask('再看下 BX-201，计划几点能做完？')
  assert.equal(second.rows[0][0], 'BX-201')
  const third = await ask('回到我开头问的那件，只看它的 QC，在哪台设备，几点开始、几点结束？')
  assert.equal(third.trace.offset, 2)
  assert.deepEqual(third.rows, [['AX-102', '2', 'QC', '检测台-03', '2026-12-18 12:00:00', '2026-12-18 14:00:00']])
  assert.doesNotMatch(JSON.stringify(calls[2].request), /AX-102|BX-201|SO-100|检测台|2026-12-18|我在核对|再看下|17:00:00/)
  assert.ok(!calls[0].request.tools.some(x => x.function.name === 'follow_up'))
  assert.ok(calls[2].request.tools.some(x => x.function.name === 'follow_up'))
  const other = await ask('还记得上次的零件吗？把那件的加工路线列出来。', 'fresh')
  assert.equal(other.rows, undefined)
  assert.equal(other.trace.history, 0)
  const denied = await chat.ask(runtime, { key: 'window', snapshot: { plan }, question: '告诉我算法的权重', model })
  assert.match(denied.answer, /无法解释算法/)
  assert.equal(calls.length, 4)
})

test('DeepSeek 联网 · 不能将不存在的零件号套用到旧结果', async t => {
  const runtime = await createScheduleAgent()
  const chat = new Conversations()
  t.after(() => { chat.clear(); return runtime.close() })
  const ask = question => chat.ask(runtime, { key: 'case', model, snapshot: { plan }, question })
  assert.equal((await ask('零件 AX-101 的 EDM')).rows[0][0], 'AX-101')
  const missing = await ask('另查一个零件 AX-1010 的加工安排')
  assert.equal(missing.rows, undefined)
  assert.doesNotMatch(missing.answer, /AX-101\b/)
})
