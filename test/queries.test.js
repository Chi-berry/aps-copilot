import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runAgent } from '../src/agent.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { plannerFor } from '../src/planner.js'
import { answerFor } from '../src/queries.js'
import { metricDefinitions } from '../src/metrics.js'
import { normalizePlan } from '../src/schedule.js'

function example() {
  return JSON.parse(readFileSync(new URL('../examples/schedule.json', import.meta.url)))
}

function askPlan(input, onTrace) {
  const plan = normalizePlan(input)
  const model = deepseekModel(process.env, true)
  assert.equal(model?.provider, 'deepseek', '问答验收需要配置在线 DeepSeek 模型')
  return question => runAgent({
    question, plan: plannerFor(plan, model), query: intent => answerFor({ plan }, question, intent), onTrace,
  })
}

test('概况指标基于当前计划解释，零件记录按 ID 去重，无法定义的指标不编造', () => {
  const input = example()
  input.tasks[5].part_code = input.tasks[6].part_code = input.tasks[0].part_code
  input.machines.push({ id: 'idle', name: '备用' })
  const plan = normalizePlan(input)
  const metric = value => answerFor({ plan }, value + '是什么指标？', { kind: 'metric', value }).answer
  assert.match(metric('零件记录'), /record_id.*7 项任务对应 3 条零件记录/)
  assert.match(metric('任务'), /7 项任务/)
  assert.match(metric('已排任务的设备'), /共 4 台.*3 台有任务/)
  assert.match(metric('按期交付组'), /2 组中有 1 组预计按期/)
  assert.match(metric('预计按期率'), /1 ÷ 2 = 50.0%/)
  assert.match(metric('预计延期组'), /2 组中有 1 组预计延期/)
  assert.match(metric('交付组'), /2 个业务单共有 2 个交付组/)
  assert.match(metric('排程基准时间'), /2026-12-18 08:00:00/)
  assert.match(metric('计划齐套'), /最晚的计划结束时间.*SO-1001.*18:00:00/)
  assert.match(metric('交期'), /截止时间.*SO-1001.*17:00:00/)
  assert.match(metric('产值'), /没有该指标的定义/)
})

test('十项指标共用纯文字口径，批次统计按实际数据计算，未知指标不编造', () => {
  const input = example()
  input.machines.push({ id: 'idle', name: '备用' })
  input.groups[1].due_ms = 28800000
  input.tasks[6].end_ms = 39600000
  const plan = normalizePlan(input)
  const metric = value => answerFor({ plan }, '', { kind: 'metric', value })
  const cases = [
    ['零件记录', /7 项任务对应 3 条零件记录/], ['任务', /7 项任务.*3 条零件记录/],
    ['已排任务的设备', /共 4 台.*3 台有任务/], ['交付组', /2 个业务单共有 2 个交付组/],
    ['按期交付组', /2 组中有 0 组预计按期/], ['预计按期率', /0 ÷ 2 = 0\.0%/],
    ['预计延期组', /2 组中有 2 组预计延期/], ['排程基准时间', /2026-12-18 08:00:00/],
    ['计划齐套', /计划齐套最晚.*SO-1002.*2026-12-18 19:00:00/],
    ['交期', /交期最早.*SO-1002.*2026-12-18 16:00:00/],
  ]
  assert.deepEqual(Object.keys(metricDefinitions).sort(), cases.map(([key]) => key).sort())
  for (const [value, pattern] of cases) {
    const definition = metricDefinitions[value]
    assert.ok(definition.includes(value))
    assert.doesNotMatch(definition, /\d|本批|例如|为例/)
    const result = metric(value)
    assert.ok(result.answer.startsWith(definition))
    assert.match(result.answer, pattern)
    assert.equal(result.rows, undefined)
  }
  assert.match(metric('产值').answer, /没有该指标的定义/)
  assert.match(metric('constructor').answer, /没有该指标的定义/)
})

function captureTable(snapshot, kind, value, question = '', filter = {}) {
  const calls = []
  const result = answerFor(snapshot, question, { kind, value, ...filter }, refs => calls.push(refs))
  assert.equal(calls.length, 1)
  assert.deepEqual(Object.keys(result).sort(), ['answer', 'columns', 'followups', 'rows'])
  assert.equal(calls[0].length, result.rows.length)
  return { ...result, refs: calls[0] }
}

test('任务引用跟随明细排序和筛选，重名设备用 ID，只给本地回调', () => {
  const input = example()
  input.tasks.reverse()
  input.machines[1].name = input.machines[0].name
  const plan = normalizePlan(input)
  const rows = [
    { part: 'AX-101', group: 'SO-1001', task: 'T1', process: 'NC', machine: 'M01' },
    { part: 'AX-101', group: 'SO-1001', task: 'T2', process: 'EDM', machine: 'M02' },
    { part: 'AX-101', group: 'SO-1001', task: 'T3', process: 'QC', machine: 'M03' },
  ]
  const { refs, ...result } = captureTable({ plan }, 'part', 'ax-101')
  assert.deepEqual(refs, rows)
  assert.deepEqual(result, answerFor({ plan }, '', { kind: 'part', value: 'ax-101' }))
  assert.doesNotMatch(JSON.stringify(result), /"T[123]"/)
  assert.deepEqual(captureTable({ plan }, 'part', 'AX-101', '第2道工序', { stage: 2 }).refs, [rows[1]])
  assert.deepEqual(captureTable({ plan }, 'process', 'edm').refs, [rows[1]])
  const selected = plan.tasks.find(t => t.id === 'T2')
  assert.deepEqual(captureTable({ plan, selected }, 'task', 'T2').refs, [rows[1]])
  assert.deepEqual(captureTable({ plan }, 'machine', '加工中心-01').refs, [{ machine: 'M01' }, { machine: 'M02' }])
  assert.deepEqual(captureTable({ plan }, 'machines').refs, [{ machine: 'M01' }, { machine: 'M03' }, { machine: 'M02' }])
})

test('同号不同记录和一单多组按全批判断，歧义仅置空对应字段，不影响其他编号或行序', () => {
  const input = example()
  input.tasks[5].part_code = input.tasks[6].part_code = 'ax-101'
  input.groups[1].business_id = 'so-1001'
  const plan = normalizePlan(input)
  assert.deepEqual(captureTable({ plan }, 'partStages').refs, [{ part: null }, { part: 'AX-102' }, { part: null }])
  assert.deepEqual(captureTable({ plan }, 'machine', 'M01').refs, [
    { part: null, group: null, task: 'T1', process: 'NC', machine: 'M01' },
    { part: 'AX-102', group: null, task: 'T4', process: 'NC', machine: 'M01' },
    { part: null, group: null, task: 'T6', process: 'NC', machine: 'M01' },
  ])
  assert.deepEqual(captureTable({ plan }, 'group', 'SO-1001').refs, [{ group: null, part: null }, { group: null, part: null }])
  assert.deepEqual(captureTable({ plan }, 'ontime').refs, [{ group: null, part: null }])
  assert.deepEqual(captureTable({ plan }, 'late').refs, [{ group: null, part: null }])
})

test('翻页引用只含当前页，能区分显示内容完全相同的任务，交付按实际排序引用', () => {
  const input = example()
  for (let i = 0; i < 31; i++) input.tasks.push({ ...input.tasks[1], task_id: 'split-' + i })
  input.groups[0].due_ms = input.groups[1].due_ms + 14400000
  const plan = normalizePlan(input)
  const page1 = captureTable({ plan }, 'machine', 'M02')
  const page2 = captureTable({ plan }, 'machine', 'M02', page1.followups[0])
  assert.equal(page1.refs.length, 30)
  assert.deepEqual(page2.rows, [page1.rows[0], page1.rows[0]])
  assert.deepEqual(page2.refs.map(ref => ref.task), ['split-29', 'split-30'])
  assert.ok(page2.refs.every(ref => ref.part === 'AX-101'))
  assert.deepEqual(captureTable({ plan }, 'ontime').refs, [{ group: 'SO-1002', part: 'BX-201' }, { group: 'SO-1001', part: 'AX-101' }])
})

test('无实体的表格逐行留空对象，无表格、无匹配和无效页码都不回调', () => {
  const plan = normalizePlan(example())
  const snapshot = { plan, previous: () => ({ plan, meta: { id: 'old', asOf: plan.baseTime, source: 'test' } }) }
  for (const kind of ['summary', 'compare']) {
    const result = captureTable(snapshot, kind)
    assert.deepEqual(result.refs, result.rows.map(() => ({})))
  }
  const fail = () => assert.fail('非表格结果不应触发引用回调')
  answerFor(snapshot, '', { kind: 'metric', value: '任务' }, fail)
  answerFor(snapshot, '', { kind: 'part', value: 'ABSENT' }, fail)
  answerFor(snapshot, '第2页', { kind: 'summary' }, fail)
})

test('零件记录与工序的关系按零件记录、不同工序代码和任务分别统计', () => {
  const plan = normalizePlan(example())
  const result = answerFor({ plan }, '三条零件记录是对应三个工序吗？', { kind: 'partStages' })
  assert.match(result.answer, /多道工序.*3 条零件记录.*3 种工序.*7 项工序任务/)
  assert.deepEqual(result.rows, [
    ['AX-101', 'R1', 'NC → EDM → QC', '3'],
    ['AX-102', 'R2', 'NC → QC', '2'],
    ['BX-201', 'R3', 'NC → QC', '2'],
  ])
})

test('同号零件的记录独立展示，同一道拆分任务合并标数，后续同名工序独立展示', () => {
  const input = example()
  input.tasks[5].part_code = input.tasks[6].part_code = input.tasks[0].part_code
  input.tasks.push({ ...input.tasks[1], task_id: 'split' },
    { ...input.tasks[1], stage_order: 4, task_id: 'next' })
  input.tasks.reverse()
  const plan = normalizePlan(input)
  const result = answerFor({ plan }, '', { kind: 'partStages' })
  assert.match(result.answer, /3 条零件记录.*3 种工序.*9 项工序任务/)
  assert.deepEqual(result.rows.find(row => row[1] === 'R1'), ['AX-101', 'R1', 'NC → EDM ×2 → QC → EDM', '5'])
  assert.deepEqual(result.rows.find(row => row[1] === 'R3'), ['AX-101', 'R3', 'NC → QC', '2'])
})

test('零件工序明细按记录分页，较长工序顺序缩略后仍保留完整任务数', () => {
  const input = example()
  for (let i = 0; i < 30; i++) {
    input.tasks.push({ ...input.tasks[0], task_id: 'new-' + i, record_id: 'extra-' + i })
    input.tasks.push({ ...input.tasks[0], task_id: 'long-' + i, stage_order: 4 + i, code: '加工'.repeat(60) })
  }
  const plan = normalizePlan(input)
  const ask = question => answerFor({ plan }, question, { kind: 'partStages' })
  const first = ask('零件记录对应哪些工序？')
  assert.equal(first.rows.length, 30)
  assert.equal(first.rows[0][3], '33')
  assert.ok(first.rows[0][2].length < 100)
  assert.match(first.rows[0][2], /另有/)
  const next = ask(first.followups[0])
  assert.equal(next.rows.length, 3)
  assert.equal(new Set([...first.rows, ...next.rows].map(row => row[1])).size, 33)
  assert.deepEqual(ask(next.followups[0]).rows, first.rows)
})

test('按期组包含恰好按期和提前齐套的交付组，与延期组互斥，空集有提示', () => {
  const input = example()
  const ask = kind => answerFor({ plan: normalizePlan(input) }, '', { kind })
  const first = ask('ontime')
  assert.match(first.answer, /SO-1002.*20:00:00.*17:00:00/)
  assert.deepEqual(first.rows, [['SO-1002', '2026-12-18 20:00:00', '2026-12-18 17:00:00', '按期', '1', 'BX-201']])
  assert.deepEqual(ask('late').rows.map(row => row[0]), ['SO-1001'])
  input.groups[0].due_ms = input.tasks[2].end_ms
  assert.deepEqual(ask('ontime').rows.map(row => row[0]), ['SO-1001', 'SO-1002'])
  assert.match(ask('late').answer, /没有预计延期/)
  input.groups[0].due_ms -= 1
  input.groups[1].due_ms = input.tasks[6].end_ms - 1
  assert.match(ask('ontime').answer, /没有预计按期/)
  assert.equal(ask('ontime').rows, undefined)
  assert.equal(ask('late').rows.length, 2)
})

test('按期清单按交付组统计且可翻页，同业务单的延期组不混入', () => {
  const input = example()
  for (let i = 0; i < 30; i++) {
    input.groups.push({ business_id: 'SO-1001', due_ms: input.tasks[0].end_ms + i })
    input.tasks.push({ ...input.tasks[0], task_id: 'add-' + i, record_id: 'row-' + i, group: i + 2 })
  }
  const plan = normalizePlan(input)
  const ask = text => answerFor({ plan }, text, { kind: 'ontime' })
  const first = ask('按期交付的是哪一组？')
  assert.equal(first.rows.length, 30)
  assert.ok(first.rows.every(row => row[0] === 'SO-1001' && row[3] === '按期'))
  const next = ask(first.followups[0])
  assert.deepEqual(next.rows.map(row => row[0]), ['SO-1002'])
  assert.deepEqual(ask(next.followups[0]).rows, first.rows)
})

test('零件按工序顺序排列，工序、工序序号和日期可以缩小明细范围', async () => {
  const input = example()
  input.tasks.reverse()
  const ask = askPlan(input)
  assert.deepEqual((await ask('AX-101 什么时候完工')).rows.map(t => t[1]), ['1', '2', '3'])
  const process = await ask('零件 AX-101 的 edm')
  const stage = await ask('AX-101 第 2 道工序')
  assert.deepEqual(process.rows, stage.rows)
  assert.equal(stage.rows.length, 1)
  assert.match(stage.answer, /预计 .*18:00:00 齐套/)
  assert.equal((await ask('设备 放电机-02 2026-12-18 排了哪些任务')).rows.length, 1)
  assert.equal((await ask('放电机-02 2026-12-19')).rows, undefined)
  assert.match((await ask('放电机-02 明天')).answer, /具体日期/)
  assert.equal((await ask('AX-1010 的 EDM')).rows, undefined)
  assert.equal((await ask('上一条提到的零件呢')).rows, undefined)
})

test('按设备 ID 区分同名设备，按记录 ID 区分同号零件，齐套不等同于零件完工', async () => {
  const input = example()
  input.machines[1].name = input.machines[0].name
  input.tasks[5].part_code = input.tasks[6].part_code = input.tasks[0].part_code
  const ask = askPlan(input)
  const machines = await ask('加工中心-01 的排程')
  assert.match(machines.answer, /重名/)
  assert.deepEqual((await ask(machines.followups[1])).rows.map(r => r[2]), ['EDM'])
  const records = await ask('AX-101')
  assert.equal(records.rows.length, 5)
  assert.equal(records.columns[0], '记录 ID')
  assert.match((await ask('AX-102')).answer, /14:00:00 完工.*18:00:00 齐套/)
})

test('超过 30 项的明细按页显示，翻页不漏任务或捏造页码', async () => {
  const input = example()
  const task = input.tasks[0]
  for (let i = 0; i < 33; i++) {
    input.tasks.push({ ...task, task_id: 'extra-' + i, part_code: 'X-' + i, record_id: 'Y-' + i })
  }
  const ask = askPlan(input)
  const first = await ask('加工中心-01 排了什么？')
  assert.equal(first.rows.length, 30)
  assert.match(first.answer, /共 36 行/)
  const second = await ask(first.followups[0])
  assert.equal(second.rows.length, 6)
  assert.equal(new Set([...first.rows, ...second.rows].map(r => r[0])).size, 36)
  assert.deepEqual((await ask(second.followups[0])).rows, first.rows)
  assert.equal((await ask('加工中心-01 第3页')).rows, undefined)
})

test('dsh 会话只产生一次工具调用，工具结果后没有额外模型回答', async () => {
  const events = []
  const ask = askPlan(example(), trace => events.push(...trace))
  const result = await ask('本次排产概况')
  assert.deepEqual(result.rows[0], ['零件记录', '3'])
  const sequence = events.filter(e => ['turn/start', 'step/start', 'user/message', 'assistant/message',
    'tool/call', 'tool/result', 'step/end', 'turn/end'].includes(e))
  assert.deepEqual(sequence, ['turn/start', 'step/start', 'user/message', 'assistant/message',
    'tool/call', 'tool/result', 'step/end', 'turn/end'])
})
