import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizePlan, RequestError, stamp } from '../src/schedule.js'
import { ScheduleStore } from '../src/store.js'

function plan(part = 'TEST-01') {
  const task = { record_id: 'a', part_code: part, code: 'QC', stage_order: 2, group: 0, machine: 0 }
  return {
    schema: 1, base_time: '2024-02-29 23:59:59',
    machines: [{ id: 'm1', name: '检测台' }, { id: 'm2', name: '检测台' }, { id: 'm3', name: '备用' }],
    groups: [{ business_id: 'order', due_ms: -1000, finish_ms: 1200 }, { business_id: 'order', due_ms: 2000 }],
    tasks: [
      { ...task, task_id: 't1', start_ms: 500, end_ms: 1200 },
      { ...task, task_id: 't2', machine: 1, start_ms: 500, end_ms: 1000 },
      { ...task, task_id: 't3', record_id: 'b', group: 1, start_ms: 1200, end_ms: 2000 },
    ],
  }
}

function run(runId, day, siteId = 'A') {
  return { siteId, runId, asOf: '2024-03-0' + day + ' 00:00:00', source: 'trial', schedule: plan(siteId + '-01') }
}

const status = expected => error => error instanceof RequestError && error.status === expected

test('按厂区、批次和内容复用只读计划，超时或淘汰后不返回旧结果', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new ScheduleStore(':memory:', 2)
  t.after(() => store.close())
  const select = (site = 'A', id = 'b') => store.select(site, id, undefined, { deferPrevious: true })
  store.put(run('a', 1))
  store.put(run('b', 2))
  store.put(run('b', 2, 'B'))
  const current = select()
  assert.equal(select().plan, current.plan)
  t.mock.timers.tick(120001)
  const fresh = select().plan
  assert.notEqual(fresh, current.plan)
  assert.equal(select('B').plan.tasks[0].part, 'B-01')
  assert.equal(select().plan, fresh)
  store.put(run('c', 3))
  assert.throws(() => current.previous(), status(404))
  store.put(run('a', 4))
  assert.throws(() => current.previous(), status(404))
  assert.throws(() => select(), status(404))
})

test('八个厂区可复用活跃快照，其他访问不会挤掉仍有读者的计划，最后一人退出后再计时', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new ScheduleStore(':memory:')
  t.after(() => store.close())
  const select = (id, pin = false) => store.select(id, 'batch', undefined, { deferPrevious: true, pin })
  for (let i = 0; i < 9; i++) store.put(run('batch', 1, 'p' + i))
  const first = select('p0', true)
  const second = select('p0', true)
  assert.equal(first.plan, second.plan)
  first.release()
  first.release()
  for (let i = 1; i <= 8; i++) select('p' + i)
  t.mock.timers.tick(120001)
  assert.equal(select('p0').plan, first.plan)
  second.release()
  t.mock.timers.tick(120001)
  assert.notEqual(select('p0').plan, first.plan)
})

test('按记录和设备 ID 统计，保留拆分任务，按最晚任务算齐套时间，支持负交期和跨日毫秒', () => {
  const p = normalizePlan(plan())
  assert.equal(p.stats.partCount, 2)
  assert.equal(p.stats.taskCount, 3)
  assert.equal(p.stats.machineCount, 2)
  assert.equal(stamp(p.groups[0].due), '2024-02-29 23:59:58')
  assert.equal(stamp(p.groups[0].finish), '2024-03-01 00:00:00.200')
  assert.equal(stamp(p.groups[1].finish), '2024-03-01 00:00:01')
})

test('拒绝仅有输入的响应、日期溢出、错误引用、重复标识和矛盾的排程', () => {
  assert.throws(() => normalizePlan({ Data: { input_data: {} } }), status(400))
  for (const invalidate of [
    p => { p.base_time = '2025-02-29 00:00:00' },
    p => { p.tasks[0].end_ms = Number.MAX_SAFE_INTEGER },
    p => { p.tasks[0].start_ms = 1300 },
    p => { p.tasks[0].machine = '0' },
    p => { p.tasks[0].group = p.groups.length },
    p => { p.machines[1].id = 'm1' },
    p => { p.tasks[1].task_id = 't1' },
    p => { p.tasks[1].part_code = 'OTHER' },
    p => { p.tasks[1].group = 1 },
    p => { p.groups[0].finish_ms = 1000 },
    p => { p.groups.push({ business_id: 'empty', due_ms: 0 }) },
  ]) {
    const data = plan()
    invalidate(data)
    assert.throws(() => normalizePlan(data), status(400), invalidate.toString())
  }
})

test('乱序导入按厂区独立保留最近批次，同一时刻按批次号排序，已选快照保持不变', t => {
  const store = new ScheduleStore(':memory:', 2)
  t.after(() => store.close())
  store.put(run('b', 3))
  store.put(run('b', 2, 'B'))
  store.put(run('z', 1))
  const selected = store.select('A', 'b')
  assert.equal(selected.previous().meta.id, 'z')
  store.put(run('a', 3))
  assert.deepEqual(store.list('A').map(r => r.id), ['b', 'a'])
  assert.equal(store.select('A', 'b').previous().meta.id, 'a')
  assert.equal(selected.previous().meta.id, 'z')
  assert.throws(() => store.select('A', 'z'), status(404))
  assert.throws(() => store.select('B', 'a'), status(404))
  assert.equal(store.select('B', 'b').plan.tasks[0].part, 'B-01')
  assert.ok(!store.select('B', 'b').previous)
  assert.throws(() => store.put(run('older', 2)), status(409))
  assert.deepEqual(store.list('A').map(r => r.id), ['b', 'a'])
  store.put(run('newest', 4))
  assert.deepEqual(store.list('A').map(r => r.id), ['newest', 'b'])
})

test('重复推送幂等，同批次更改来源、时间或内容时回滚，保留原始版本', t => {
  const store = new ScheduleStore(':memory:')
  t.after(() => store.close())
  const data = run('x', 1)
  assert.equal(store.put(data).created, true)
  assert.equal(store.put(run('x', 1)).created, false)
  const before = store.select('A', 'x')
  for (const conflict of [{ source: 'published' }, { asOf: run('x', 2).asOf }, { schedule: plan('changed') }]) {
    assert.throws(() => store.put({ ...data, ...conflict }), status(409))
    assert.deepEqual(store.select('A', 'x'), before)
  }
  assert.equal(store.list('A').length, 1)
})

test('只持久化业务字段，重启调小保留数时分厂区淘汰', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aps-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = join(dir, 'runs.sqlite')
  const marker = 'synthetic-private-marker'
  const data = run('recent', 2)
  data.schedule.Data = { token: marker }
  data.schedule.tasks[0].private_note = marker
  data.schedule.history = [marker]
  const store = new ScheduleStore(db, 2)
  try {
    for (const site of ['A', 'B']) store.put(run('old', 1, site))
    store.put(data)
    store.put(run('recent', 2, 'B'))
    assert.equal(store.put(run('recent', 2)).created, false)
    for (const file of readdirSync(dir)) assert.equal(readFileSync(join(dir, file)).includes(marker), false)
  } finally {
    store.close()
  }
  const reopened = new ScheduleStore(db, 1)
  try {
    for (const site of ['A', 'B']) {
      assert.deepEqual(reopened.list(site).map(r => r.id), ['recent'])
      assert.deepEqual(reopened.select(site, 'recent').plan, normalizePlan(plan(site + '-01')))
    }
  } finally {
    reopened.close()
  }
})

test('本地试排文件的记录数、设备数、工序时间和各组齐套时间与源文件一致', {
  skip: !process.env.APS_SAMPLE_PATH,
}, () => {
  const raw = JSON.parse(readFileSync(process.env.APS_SAMPLE_PATH, 'utf8'))
  const p = normalizePlan(raw)
  assert.equal(p.stats.taskCount, raw.tasks.length)
  assert.equal(p.stats.partCount, new Set(raw.tasks.map(row => row.record_id)).size)
  assert.equal(p.stats.machineCount, new Set(raw.tasks.map(row => raw.machines[row.machine].id)).size)
  const [year, month, day, hour, minute, second] = raw.base_time.split(/[- :]/).map(Number)
  const base = Date.UTC(year, month - 1, day, hour, minute, second)
  const byId = new Map(raw.tasks.map(row => [row.task_id, row]))
  for (const task of p.tasks) {
    const row = byId.get(task.id)
    assert.equal(task.start - base, row.start_ms)
    assert.equal(task.end - base, row.end_ms)
    assert.ok(p.machines[task.machine].id === raw.machines[row.machine].id)
  }
  assert.equal(p.groups.length, raw.groups.length)
  for (const [i, group] of p.groups.entries()) {
    assert.equal(group.finish - base, raw.groups[i].finish_ms)
    assert.equal(group.due - base, raw.groups[i].due_ms)
  }
})
