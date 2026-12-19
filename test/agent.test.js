import assert from 'node:assert/strict'
import test from 'node:test'
import { createScheduleAgent, runAgent } from '../src/agent.js'

test('同一组插件处理并发、错误与重复提问，结束后没有剩余请求、Agent 或 Session', async t => {
  const runtime = await createScheduleAgent()
  t.after(() => runtime.close())
  const empty = { requests: 0, agents: 0, sessions: 0 }
  assert.deepEqual(runtime.stats(), empty)
  const ask = i => runtime.run({
    question: '零件 ' + i,
    async plan(text) {
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(text, '零件 ' + i)
      return { kind: 'part', value: text }
    },
    query: ({ value }) => ({ answer: i + '/' + value }),
  })
  for (let n = 0; n < 10; n++) {
    const ids = Array.from({ length: 5 }, (_, i) => String(5 * n + i))
    assert.deepEqual(await Promise.all(ids.map(ask)), ids.map(i => ({ answer: i + '/零件 ' + i })))
    assert.deepEqual(runtime.stats(), empty)
  }
  for (const stage of ['plan', 'query', 'schema', 'trace']) {
    await assert.rejects(runtime.run({
      question: '概况',
      plan() {
        if (stage === 'plan') throw new Error('plan')
        return { kind: stage === 'schema' ? 'shell' : 'summary' }
      },
      query() {
        if (stage === 'query') throw new Error('query')
        return { answer: 'ok' }
      },
      onTrace() { if (stage === 'trace') throw new Error('trace') },
    }))
    assert.deepEqual(runtime.stats(), empty)
  }
  assert.deepEqual(await ask('A'), { answer: 'A/零件 A' })
  await runtime.close()
  await assert.rejects(ask('B'), /已关闭/)
})

test('dsh 只规划一次、只查询一次，直接返回表格和追问', async () => {
  const calls = []
  const question = '零件 A-12 排到哪台机？'
  const intent = { kind: 'part', value: 'A-12' }
  const result = {
    answer: 'A-12 已排到 M1。',
    columns: ['设备', '数量'],
    rows: [['M1', '10']],
    followups: ['M1 还有哪些任务？'],
  }
  const answer = await runAgent({
    question,
    async plan(text, signal) {
      calls.push(text)
      assert.ok(signal instanceof AbortSignal)
      assert.equal(signal.aborted, false)
      return intent
    },
    query(args) {
      calls.push(args)
      return result
    },
  })
  assert.deepEqual(calls, [question, intent])
  assert.deepEqual(answer, result)
})

test('并发请求使用独立的会话和业务查询', async () => {
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const first = runAgent({
    question: '甲厂概览',
    async plan(text) {
      started.resolve()
      await resume.promise
      assert.equal(text, '甲厂概览')
      return { kind: 'summary' }
    },
    query: ({ kind }) => ({ answer: '甲厂 ' + kind }),
  })
  await started.promise
  try {
    const second = await runAgent({
      question: '乙厂逾期',
      plan: async () => ({ kind: 'late' }),
      query: ({ kind }) => ({ answer: '乙厂 ' + kind }),
    })
    assert.deepEqual(second, { answer: '乙厂 late' })
  } finally {
    resume.resolve()
  }
  assert.deepEqual(await first, { answer: '甲厂 summary' })
})

test('未知操作、无效参数和注入厂区均在工具执行前拒绝', async () => {
  for (const intent of [{ kind: 'shell' }, { kind: 'part', value: 1 }, { kind: 'summary', plant: 'B' }]) {
    let queries = 0
    await assert.rejects(runAgent({
      question: '查询',
      plan: async () => intent,
      query() {
        queries++
        return { answer: '越权' }
      },
    }), /未返回有效结果/)
    assert.equal(queries, 0)
  }
})

test('规划或查询失败时保留业务异常，不重试、不生成替代回答', async () => {
  for (const stage of ['plan', 'query']) {
    const failure = Object.assign(new Error('无法查询'), { code: 'UNAVAILABLE' })
    const calls = []
    await assert.rejects(runAgent({
      question: '查询',
      async plan() {
        calls.push('plan')
        if (stage === 'plan') throw failure
        return { kind: 'help' }
      },
      query() {
        calls.push('query')
        throw failure
      },
    }), error => error === failure)
    assert.deepEqual(calls, stage === 'plan' ? ['plan'] : ['plan', 'query'])
  }
})

test('工具输出必须符合业务结果格式', async () => {
  await assert.rejects(runAgent({
    question: '查询',
    plan: async () => ({ kind: 'refuse' }),
    query: () => ({ answer: '只支持排产业务数据查询。', token: '不应返回的字段' }),
  }), /未返回有效结果/)
})
