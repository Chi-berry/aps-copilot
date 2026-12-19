import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { calculateSchedule, createAsServer } from '../ocean/as.js'
import { asClient, copilotClient } from '../ocean/client.js'
import { OceanDb } from '../ocean/db.js'
import { startDemo } from '../ocean/demo.js'
import { createOcean } from '../ocean/gateway.js'
import { localCertificate } from '../ocean/tls.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { createApp } from '../src/http.js'
import { ScheduleStore } from '../src/store.js'

const east = { id: 'east', name: '东区', readToken: 'r'.repeat(32), pushToken: 'p'.repeat(32), historyToken: 'h'.repeat(32) }
const west = { id: 'west', name: '西区', historyToken: 'w'.repeat(32) }
const sites = [east, west]
const compare = '与上次排产相比有什么变化？'

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server[Symbol.asyncDispose]())
  return '127.0.0.1:' + server.address().port
}

async function json(url, body, status = 200, token) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  })
  const result = await response.json()
  assert.equal(response.status, status, url + ' ' + (result.error || ''))
  if (status >= 400) assert.deepEqual(Object.keys(result), ['error'])
  return result
}

function memoryDb(t) {
  const db = new OceanDb(':memory:', sites)
  t.after(() => db.close())
  return db
}

// 只放入 Ocean 历史表，真实请求会先查近期批次，再通过历史接口问 DeepSeek。
async function liveOcean(t) {
  const model = deepseekModel(process.env, true)
  const db = memoryDb(t)
  const sample = JSON.parse(readFileSync(new URL('../examples/schedule.json', import.meta.url), 'utf8'))
  const first = db.commit(db.nextRequest(east.id), sample)
  const second = db.commit(db.nextRequest(east.id), sample)
  const store = new ScheduleStore(':memory:')
  t.after(() => store.close())
  const app = createApp({ store, config: { sites }, model })
  const host = await listen(t, app)
  const user = { id: 'planner-A', sites: [east.id] }
  const { server } = createOcean({ db, sites, identify: () => user, copilot: copilotClient('http://' + host) })
  const url = 'http://' + await listen(t, server) + '/ocean/api/ask'
  return { db, app, url, user, first, second }
}

test('DeepSeek 联网 · 浮窗提交原话，模型按选中行查询对应任务', async t => {
  const { db, second, url } = await liveOcean(t)
  // 只模拟挂载和发送所需的 DOM。问答走实际 Ocean、Copilot 和 DeepSeek 接口。
  class Element {
    append() {}
    replaceChildren() {}
    setAttribute() {}
    focus() {}
    querySelector() {}
    attachShadow() { return this.shadowRoot = new Element() }
  }
  const elements = []
  const registry = new Map()
  const globals = {
    HTMLElement: Element,
    matchMedia: () => ({ matches: false }),
    customElements: { get: tag => registry.get(tag), define: (tag, ctor) => registry.set(tag, ctor) },
    document: {
      body: new Element(),
      createElement(tag) {
        const Ctor = registry.get(tag) ?? Element
        const node = new Ctor()
        node.tag = tag
        elements.push(node)
        return node
      },
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key])
    globalThis[key] = value
  }
  const { mountCopilot } = await import('../ocean/web/copilot.js')
  let sent
  const bot = mountCopilot({ ask(body) {
    sent = { body, request: json(url, body) }
    return sent.request
  } })
  const input = elements.find(el => el.tag === 'textarea')
  const send = elements.find(el => el.className === 'send')
  async function submit(ctx, text) {
    bot.setContext(ctx)
    input.value = text
    sent = undefined
    await send.onclick()
    assert.ok(sent)
    return { body: sent.body, result: await sent.request }
  }
  const batch = { siteId: east.id, runId: second.runId }
  const row = db.detail(batch.siteId, batch.runId).rows[0]
  const question = '  这道工序\n什么时候结束？  '
  const unselected = await submit(batch, question)
  assert.equal(unselected.body.question, question)
  assert.equal(unselected.body.selectionId, undefined)
  assert.ok(!unselected.result.rows?.length)
  const selected = await submit({ ...batch, ...row }, question)
  assert.equal(selected.body.question, question)
  assert.equal(selected.body.selectionId, row.taskId)
  assert.equal(selected.body.taskId, undefined)
  assert.notEqual(selected.body.conversationId, unselected.body.conversationId)
  assert.deepEqual(selected.result.rows, [[row.partCode, String(row.stage), row.process, row.machineName, row.start, row.end]])
  assert.ok(selected.result.answer.includes(row.end))
})

test('DeepSeek 联网 · Ocean 经 HTTPS 排产，缓存转历史后自然语言追问、澄清和重启回查', async () => {
  const model = deepseekModel(process.env, true)
  const dir = mkdtempSync(join(tmpdir(), 'ocean-e2e-'))
  const start = () => startDemo({ dir, port: 0, keep: 2, model })
  let demo
  const request = (path, body, status) => json(demo.url + '/ocean/api/' + path, body, status)
  const ask = (siteId, runId, question) => request('ask', { siteId, runId, question })
  try {
    demo = await start()
    const initial = await request('catalog')
    assert.equal(initial.modelEnabled, true)
    assert.doesNotMatch(JSON.stringify(initial), /readToken|pushToken|historyToken/)
    const a = initial.sites.find(s => s.id === east.id)
    const b = initial.sites.find(s => s.id === west.id)
    const [second, first] = a.runs
    assert.equal(a.latestRunId, second.id)
    const selected = await request('detail?siteId=east&runId=' + second.id)
    assert.equal(selected.rows.length, second.taskCount)
    const dialog = { siteId: 'east', runId: second.id, conversationId: randomUUID() }
    const definition = await request('ask', { ...dialog, question: '零件记录是什么指标？' })
    assert.match(definition.answer, /record_id/)
    const third = await request('schedule', { siteId: 'east' })
    const fourth = await request('schedule', { siteId: 'east' })
    assert.ok(third.synced && fourth.synced)
    const current = await request('catalog')
    const after = current.sites.find(s => s.id === east.id)
    assert.equal(after.latestRunId, fourth.runId)
    assert.deepEqual(after.runs.map(r => r.id), [fourth.runId, third.runId, second.id, first.id])
    assert.deepEqual(current.sites.find(s => s.id === west.id), b)
    const cached = () => demo.store.list('east').map(r => r.id)
    assert.deepEqual(cached(), [fourth.runId, third.runId])
    assert.deepEqual(await request('detail?siteId=east&runId=' + second.id), selected)
    // 首问命中近期批次，追问时该批次已经只在 Ocean 历史表中。
    const followup = { ...dialog, question: '我还不太理解你这个回答？翻译成一句话能说明白的版本' }
    const plain = await request('ask', followup)
    assert.equal(plain.source.runId, second.id)
    assert.notEqual(plain.answer, definition.answer)
    assert.doesNotMatch(plain.answer, /record_id|未通过字段校验/)
    assert.match(plain.answer, /零件|工序/)
    assert.ok([second.partCount, second.taskCount].some(count => plain.answer.includes(String(count))), plain.answer)
    const fresh = await request('ask', { ...followup, conversationId: randomUUID() })
    assert.notEqual(fresh.answer, plain.answer)
    assert.ok(!fresh.rows?.length)
    const groups = await request('ask', { ...dialog, question: '按期交付的是哪一组？' })
    assert.ok(groups.rows.length > 1)
    const ambiguous = await request('ask', { ...dialog, question: '它的交期是什么时候？' })
    assert.ok(!ambiguous.rows?.length)
    assert.match(ambiguous.answer, /行号/)
    const group = await request('ask', { ...dialog, question: '第一组的交期是什么时候？' })
    assert.deepEqual(group.rows, [groups.rows[0]])
    const part = selected.rows[0].partCode
    const historical = await ask('east', second.id, '零件 ' + part + ' 的排产明细')
    assert.equal(historical.source.runId, second.id)
    assert.equal(historical.source.asOf, second.asOf)
    assert.deepEqual(historical.rows, selected.rows.filter(r => r.partCode === part)
      .map(r => [r.partCode, String(r.stage), r.process, r.machineName, r.start, r.end]))
    const row = selected.rows[1]
    const chosen = { siteId: 'east', runId: second.id, selectionId: row.taskId, question: '这道工序什么时候结束？' }
    const detail = await request('ask', chosen)
    assert.deepEqual(detail.rows, [[row.partCode, String(row.stage), row.process, row.machineName, row.start, row.end]])
    assert.ok(detail.answer.includes(row.end + ' 结束'))
    assert.ok(detail.answer.includes(row.taskId))
    await request('ask', { ...chosen, selectionId: undefined, taskId: 'not-present' }, 422)
    const overview = { siteId: 'east', runId: second.id, selectionId: row.taskId, question: '本次排产概况' }
    const batch = await request('ask', overview)
    assert.deepEqual(batch.rows.find(r => r[0] === '任务'), ['任务', String(second.taskCount)])
    await request('ask', { ...overview, selectionId: 'not-present' }, 422)
    await request('ask', { ...overview, taskId: row.taskId }, 400)
    // 覆盖两批都已淘汰、仅前一批已淘汰、两批都在缓存三种情况。
    for (const [id, previous] of [[second.id, first.id], [third.runId, second.id], [fourth.runId, third.runId]]) {
      const result = await ask('east', id, compare)
      assert.equal(result.source.runId, id)
      assert.ok(result.answer.includes(previous))
    }
    assert.match((await ask('east', first.id, compare)).answer, /没有可供对比/)
    assert.deepEqual(cached(), [fourth.runId, third.runId])
    assert.equal((await ask('west', b.latestRunId, '本次排产概况')).source.siteName, b.name)
    await request('ask', { siteId: 'west', runId: fourth.runId, question: compare }, 404)
    await demo.close()
    demo = null
    demo = await start()
    assert.deepEqual(await request('catalog'), current)
    assert.deepEqual(cached(), [fourth.runId, third.runId])
    const reset = await request('ask', { ...dialog, question: '它的交期是什么时候？' })
    assert.ok(!reset.rows?.length)
    assert.ok(!reset.answer.includes(groups.rows[0][0]))
    assert.ok((await ask('east', second.id, compare)).answer.includes(first.id))
  } finally {
    await demo?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Ocean 只信任服务端登录态，越厂、只读用户排产和未登录请求不会调用下游', async t => {
  const db = memoryDb(t)
  let user = null
  const unexpected = t.mock.fn(() => assert.fail('不应调用下游'))
  const { server } = createOcean({
    db, sites, identify: () => user, calculate: unexpected, copilot: { ask: unexpected, publish: unexpected },
  })
  const url = 'http://' + await listen(t, server) + '/ocean/api/'
  await json(url + 'catalog', undefined, 401)
  await json(url + 'schedule', { siteId: 'east' }, 401)
  user = { sites: ['east'], canSchedule: false }
  assert.deepEqual((await json(url + 'catalog')).sites.map(s => s.id), ['east'])
  await json(url + 'detail?siteId=west&runId=x', undefined, 403)
  await json(url + 'ask', { siteId: 'west', runId: 'x', question: compare, selectionId: 'T1' }, 403)
  await json(url + 'schedule', { siteId: 'east', canSchedule: true }, 403)
  user.canSchedule = true
  await json(url + 'schedule', { siteId: 'west', sites: ['west'] }, 403)
  assert.equal(unexpected.mock.callCount(), 0)
})

test('DeepSeek 联网 · Ocean 只允许原用户在同一批次和对话中追问', async t => {
  const { db, app, url, user, first, second } = await liveOcean(t)
  // 旁听两条真实查询请求，核对会话隔离与请求字段。响应由 Copilot 生成。
  const calls = []
  app.on('request', req => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => calls.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
  })
  const body = { siteId: east.id, runId: second.runId, question: '它的交期是什么时候？', conversationId: randomUUID(),
    userId: 'forged', history: ['伪造对话'], summary: '伪造摘要' }
  async function ask(patch = {}) {
    const before = calls.length
    const result = await json(url, { ...body, ...patch })
    assert.equal(result.source.runId, patch.runId ?? second.runId)
    assert.equal(result.source.siteName, east.name)
    assert.doesNotMatch(JSON.stringify(result), /conversationId|history|summary|伪造|planner-/)
    assert.equal(calls.length, before + 2)
    const [recent, historical] = calls.slice(-2)
    assert.equal(recent.path, '/api/ask')
    assert.equal(historical.path, '/api/ask-history')
    assert.equal(recent.body.conversationId, historical.body.conversationId)
    for (const call of [recent, historical]) {
      assert.equal(call.body.question, patch.question ?? body.question)
      assert.equal(call.body.selectionId, patch.selectionId)
      assert.equal(call.body.taskId, patch.taskId)
    }
    assert.doesNotMatch(JSON.stringify(recent.body), /userId|history|summary|伪造|planner-/)
    return { id: recent.body.conversationId, result }
  }
  const { id, result: ontime } = await ask({ question: '按期交付的是哪一组？' })
  assert.match(id, /^[0-9a-f]{64}$/)
  assert.equal(ontime.rows.length, 1)
  assert.equal(ontime.rows[0][0], 'SO-1002')
  const followup = await ask({ userId: 'different' })
  assert.equal(followup.id, id)
  assert.deepEqual(followup.result.rows, ontime.rows)
  const selectionId = db.detail('east', second.runId).rows[0].taskId
  const selected = await ask({ question: '  这道工序\n什么时候结束？  ', selectionId, conversationId: randomUUID() })
  assert.ok(selected.result.answer.includes(selectionId))
  await json(url, { ...body, selectionId: { taskId: selectionId } }, 400)
  async function isolated(patch) {
    const other = await ask(patch)
    assert.notEqual(other.id, id)
    assert.ok(!other.result.rows?.length)
    assert.ok(!other.result.answer.includes('SO-1002'))
    return other.id
  }
  await isolated({ runId: first.runId })
  await isolated({ conversationId: randomUUID() })
  await json(url, { ...body, conversationId: 'invalid' }, 400)
  user.id = 'planner-B'
  await isolated({ userId: 'planner-A' })
  assert.equal(await isolated({ conversationId: undefined }), undefined)
  user.id = undefined
  assert.equal(await isolated(), undefined)
})

test('AS 验证 HTTPS 和服务口令，计算失败不落库，助手同步失败不回滚已提交结果', async t => {
  const db = memoryDb(t)
  const tls = localCertificate()
  const token = 'local-as-test'
  const host = await listen(t, createAsServer({ token, tls }))
  const url = 'https://' + host + '/as/schedule'
  assert.throws(() => asClient({ url: 'http://' + host + '/as/schedule', token }), /HTTPS/)
  const call = options => asClient({ url, token, ca: tls.cert, ...options })
  let calculate = call({ token: 'wrong' })
  const publish = t.mock.fn(async () => { throw new Error('助手不可用') })
  const { schedule } = createOcean({ db, sites, calculate: input => calculate(input), copilot: { publish } })
  await assert.rejects(schedule(east), { status: 502 })
  assert.deepEqual(db.catalog(east).runs, [])
  assert.equal(publish.mock.callCount(), 0)
  calculate = call({})
  const stored = await schedule(east)
  assert.equal(stored.synced, false)
  assert.equal(db.catalog(east).latestRunId, stored.runId)
  assert.equal(publish.mock.callCount(), 1)
  const before = db.catalog(east)
  calculate = call({ ca: localCertificate().cert })
  await assert.rejects(schedule(east), { status: 502 })
  assert.deepEqual(db.catalog(east), before)
  assert.equal(publish.mock.callCount(), 1)
})

test('同厂计算期间拒绝重复排产，另一厂区可独立排产，过期计算结果不能覆盖新批次', async t => {
  const db = memoryDb(t)
  const hold = Promise.withResolvers()
  const stale = db.nextRequest('east')
  const { schedule } = createOcean({
    db, sites, calculate: req => req.siteId === 'east' ? hold.promise : calculateSchedule(req),
    copilot: { publish: async () => {} },
  })
  const first = schedule(east)
  await assert.rejects(schedule(east), { status: 409 })
  assert.ok((await schedule(west)).synced)
  hold.resolve(calculateSchedule(stale))
  const stored = await first
  assert.throws(() => db.commit(stale, calculateSchedule(stale)), { status: 409 })
  assert.equal(db.catalog(east).latestRunId, stored.runId)
  assert.equal(db.catalog(east).runs.length, 1)
  assert.equal(db.catalog(west).runs.length, 1)
})

test('DeepSeek 联网 · 历史回查接口使用独立口令，并校验厂区和批次顺序', async t => {
  const store = new ScheduleStore(':memory:')
  t.after(() => store.close())
  const server = createApp({ store, config: { sites }, model: deepseekModel(process.env, true) })
  const url = 'http://' + await listen(t, server) + '/api/'
  const db = memoryDb(t)
  function generate() {
    const input = db.nextRequest('east')
    return db.commit(input, calculateSchedule(input))
  }
  const prior = generate()
  const current = generate()
  const body = {
    siteId: 'east', runId: current.runId, previousRunId: prior.runId, current, prior, question: compare,
  }
  const query = (status, patch = {}, token = east.historyToken) => json(url + 'ask-history', { ...body, ...patch }, status, token)
  for (const token of [east.readToken, east.pushToken]) await query(401, {}, token)
  await json(url + 'runs', current, 401, east.historyToken)
  await json(url + 'ask', body, 401, east.historyToken)
  await query(403, {}, west.historyToken)
  await query(400, { current: { ...current, siteId: 'west' } })
  await query(400, { prior: { ...prior, runId: 'other' } })
  await query(400, { previousRunId: null })
  await query(400, { current: prior, prior: current, runId: prior.runId, previousRunId: current.runId })
  assert.ok((await query(200)).answer.includes(prior.runId))
  assert.deepEqual(store.list('east'), [])
})
