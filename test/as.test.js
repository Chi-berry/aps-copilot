import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { calculateSchedule, createAsServer, demoInput } from '../ocean/as.js'
import { normalizePlan } from '../src/schedule.js'

test('两厂模拟结果可正常入库，工序顺序、加工时长和设备占用一致', () => {
  for (const siteId of ['east', 'west']) {
    const input = demoInput(siteId)
    for (let revision = 1; revision <= 6; revision++) {
      const schedule = calculateSchedule({ siteId, revision, input })
      const plan = normalizePlan(schedule)
      assert.equal(plan.stats.partCount, 12)
      assert.equal(plan.stats.machineCount, 5)
      assert.equal(plan.stats.taskCount, 36)
      assert.ok(plan.groups.some(g => g.finish > g.due))
      assert.ok(plan.groups.some(g => g.finish <= g.due))
      const free = new Map()
      const ready = new Map()
      for (const task of schedule.tasks) {
        const order = input.orders[task.group]
        assert.equal(schedule.groups[task.group].business_id, order.id)
        const part = order.parts.find(p => p.id === task.record_id)
        const step = part.operations[task.stage_order - 1]
        assert.equal(task.code, step.code)
        assert.equal(input.machines[task.machine].code, step.code)
        assert.equal(task.end_ms - task.start_ms, step.minutes * 60_000)
        assert.ok(task.start_ms >= (free.get(task.machine) ?? 0))
        assert.ok(task.start_ms >= (ready.get(task.record_id) ?? 0))
        free.set(task.machine, task.end_ms)
        ready.set(task.record_id, task.end_ms)
      }
    }
  }
})

test('相同输入和版本可复现，版本间任务 ID 不变，换机及齐套时间有据可查', () => {
  const input = demoInput('east')
  const run = revision => calculateSchedule({ siteId: 'east', revision, input })
  const first = run(1)
  const next = run(2)
  assert.deepEqual(input, demoInput('east'))
  assert.deepEqual(first, run(1))
  assert.deepEqual(first.tasks.map(t => t.task_id), next.tasks.map(t => t.task_id))
  assert.equal(first.tasks[0].part_code, 'AX-101')
  assert.equal(first.machines[first.tasks[1].machine].name, '放电机-02')
  assert.notEqual(first.tasks[0].machine, next.tasks[0].machine)
  assert.equal(first.groups[0].business_id, 'SO-1001')
  assert.equal(first.groups[0].finish_ms - first.groups[0].due_ms, -10 * 60_000)
  assert.equal(next.groups[0].finish_ms - next.groups[0].due_ms, 5 * 60_000)
})

test('拒绝无效版本、错厂工单、重复记录和无法安排的工序', () => {
  assert.throws(() => demoInput('unknown'))
  for (const revision of [0, 1.5, '1', -1]) {
    assert.throws(() => calculateSchedule({ siteId: 'west', revision, input: demoInput('west') }))
  }
  for (const change of [
    input => { input.siteId = 'east' },
    input => { input.baseTime = '2026-02-29 12:00:00' },
    input => { input.machines[1].id = input.machines[0].id },
    input => { input.orders[0].parts[1].id = input.orders[0].parts[0].id },
    input => { input.orders[0].parts[0].operations[0].minutes = -1 },
    input => { input.orders[0].parts[0].operations[0].code = 'UNKNOWN' },
  ]) {
    const input = demoInput('west')
    change(input)
    assert.throws(() => calculateSchedule({ siteId: 'west', revision: 1, input }))
  }
})

test('AS 鉴权和请求校验生效，排程结果由 HTTP 提交的工单、设备和工时决定', async t => {
  assert.throws(() => createAsServer({ token: '' }))
  const token = 'test-as-only'
  const server = createAsServer({ token })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server[Symbol.asyncDispose]())
  const root = 'http://127.0.0.1:' + server.address().port
  assert.deepEqual(await (await fetch(root + '/healthz')).json(), { ok: true })
  assert.equal((await fetch(root + '/as/schedule')).status, 404)
  const input = {
    siteId: 'west', baseTime: '2026-12-19 10:30:00',
    machines: [{ id: 'C1', name: '演示切割机', code: 'CUT' }],
    orders: [{ id: 'SO-TEST', dueMinutes: 60, parts: [{
      id: 'REC-1', partCode: 'PART-A', operations: [{ code: 'CUT', minutes: 37 }],
    }] }],
  }
  const body = JSON.stringify({ siteId: 'west', revision: 1, input })
  async function post(status, data, authorization = 'Bearer ' + token, type = 'application/json') {
    const response = await fetch(root + '/as/schedule', {
      method: 'POST', body: data, headers: { authorization, 'Content-Type': type },
    })
    assert.equal(response.status, status)
    const result = await response.json()
    if (status !== 200) assert.deepEqual(Object.keys(result), ['error'])
    return result
  }
  await post(401, body, '')
  await post(401, body, 'Bearer test-as-fake')
  await post(415, body, 'Bearer ' + token, 'text/plain')
  await post(413, 'x'.repeat(128 * 1024 + 1))
  await post(400, '{')
  await post(400, 'null')
  await post(400, JSON.stringify({ siteId: 'east', revision: 1, input }))
  const { schedule } = await post(200, body)
  assert.equal(normalizePlan(schedule).stats.taskCount, 1)
  assert.equal(schedule.base_time, input.baseTime)
  assert.deepEqual(schedule.machines, [{ id: 'C1', name: '演示切割机' }])
  assert.deepEqual(schedule.groups, [{ business_id: 'SO-TEST', due_ms: 60 * 60_000, finish_ms: 37 * 60_000 }])
  assert.equal(schedule.tasks[0].part_code, 'PART-A')
  assert.equal(schedule.tasks[0].end_ms, 37 * 60_000)
})
