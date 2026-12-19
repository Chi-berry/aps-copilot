import { stamp } from './schedule.js'
import { processIn } from './planner.js'
import { metricDefinitions } from './metrics.js'

const MAX_ROWS = 30
const tips = ['本次排产概况', '哪些订单预计延期？', '哪些设备排的任务最多？']
const isLate = g => g.finish > g.due
const countLate = plan => plan.groups.reduce((n, g) => n + Number(isLate(g)), 0)
const onTimeRate = (onTime, total) => (onTime / total * 100).toFixed(1) + '%'
const uniqueCount = values => new Set(values).size
const same = (a, b) => a.toUpperCase() === b.toUpperCase()

function table(answer, columns, rows, followups = [], format = row => row, references = () => ({})) {
  return { answer, columns, rows, followups, format, references }
}

// 编号查询忽略大小写。只跟踪本页涉及的编号，但在整个批次内判断能否唯一定位。
function clearAmbiguous(refs, key, source, code, identity) {
  const matches = new Map()
  for (const ref of refs) {
    if (ref[key]) matches.set(ref[key].toUpperCase(), undefined)
  }
  if (!matches.size) return
  for (const item of source) {
    const name = code(item).toUpperCase()
    if (!matches.has(name)) continue
    const seen = matches.get(name)
    if (seen === undefined) matches.set(name, identity(item))
    else if (seen !== identity(item)) matches.set(name, null)
  }
  for (const ref of refs) {
    if (ref[key] && matches.get(ref[key].toUpperCase()) == null) ref[key] = null
  }
}

function render(result, question, plan, capture) {
  if (!result.rows) return result
  const { columns, rows, format } = result
  const pageSuffix = /\s*第\s*(\d+)\s*页[？?]?\s*$/
  const page = Number(question.match(pageSuffix)?.[1] ?? 1)
  const pages = Math.ceil(rows.length / MAX_ROWS)
  if (page < 1 || page > pages) return { answer: '查询结果共 ' + pages + ' 页，请重新指定页码。' }
  const start = (page - 1) * MAX_ROWS
  let answer = result.answer
  const followups = []
  if (pages > 1) {
    answer += ' 共 ' + rows.length + ' 行，当前第 ' + page + '/' + pages + ' 页。'
    const base = question.replace(pageSuffix, '').replace(/[？?。]\s*$/, '')
    const link = n => base + ' 第' + n + '页'
    if (base.length <= 480 && page > 1) followups.push(link(page - 1))
    if (base.length <= 480 && page < pages) followups.push(link(page + 1))
  }
  followups.push(...result.followups)
  const shown = rows.slice(start, start + MAX_ROWS)
  const formatted = shown.map(row => format(row).map(String))
  if (typeof capture === 'function') {
    const refs = shown.map(row => result.references(row))
    clearAmbiguous(refs, 'part', plan.tasks, t => t.part, t => t.record)
    clearAmbiguous(refs, 'group', plan.groups, g => g.business, g => g)
    capture(refs)
  }
  return { answer, columns, rows: formatted, followups }
}

function lateText(group) {
  const delta = group.finish - group.due
  if (delta <= 0) return '按期'
  if (delta < 60000) return '晚不到 1 分钟'
  if (delta < 3600000) return '晚约 ' + Math.round(delta / 60000) + ' 分钟'
  return '晚约 ' + (delta / 3600000).toFixed(1) + ' 小时'
}

function summary(plan) {
  const { partCount, taskCount, machineCount, examplePart } = plan.stats
  const late = countLate(plan)
  const business = uniqueCount(plan.groups.map(g => g.business))
  const latest = plan.groups.reduce((end, g) => Math.max(end, g.finish), -Infinity)
  return table('共 ' + business + ' 个业务单，按业务单和交期分为 ' + plan.groups.length +
    ' 个交付组。其中 ' + late + ' 组预计延期，最晚计划完工时间为 ' + stamp(latest) + '。',
    ['指标', '本批次'], [
      ['零件记录', partCount], ['任务', taskCount], ['已排任务的设备', machineCount],
      ['按期交付组', plan.groups.length - late], ['预计按期率（按交付组）',
        onTimeRate(plan.groups.length - late, plan.groups.length)],
      ['排程基准时间', plan.baseTime],
    ], ['零件 ' + examplePart + ' 的排产明细', tips[1], tips[2]])
}

function metric(plan, value) {
  const { partCount, taskCount, machineCount } = plan.stats
  const total = plan.groups.length
  const late = countLate(plan)
  const onTime = total - late
  const followups = ['按期交付的是哪一组？', tips[1], tips[0]]
  let data
  switch (value) {
    case '零件记录':
      data = '本批次 ' + taskCount + ' 项任务对应 ' + partCount + ' 条零件记录。'
      break
    case '任务':
      data = '本批次共 ' + taskCount + ' 项任务，涉及 ' + partCount + ' 条零件记录。'
      break
    case '已排任务的设备':
      data = '本批次设备清单共 ' + plan.machines.length + ' 台，其中 ' + machineCount + ' 台有任务。'
      break
    case '交付组':
      data = '本批次 ' + uniqueCount(plan.groups.map(g => g.business)) + ' 个业务单共有 ' + total + ' 个交付组。'
      break
    case '按期交付组':
      data = '本批次 ' + total + ' 组中有 ' + onTime + ' 组预计按期。'
      break
    case '预计按期率':
      data = '本批次 ' + onTime + ' ÷ ' + total + ' = ' + onTimeRate(onTime, total) + '。'
      break
    case '预计延期组':
      data = '本批次 ' + total + ' 组中有 ' + late + ' 组预计延期。'
      break
    case '排程基准时间':
      data = '本批次以厂区当地时间 ' + plan.baseTime + ' 为基准。'
      break
    case '计划齐套':
    case '交期': {
      const byFinish = value === '计划齐套'
      const example = byFinish
        ? plan.groups.reduce((a, b) => a.finish >= b.finish ? a : b)
        : plan.groups.reduce((a, b) => a.due <= b.due ? a : b)
      data = '以本批次' + (byFinish ? '计划齐套最晚' : '交期最早') + '的交付组为例，业务单 ' +
        example.business + '，交期为 ' + stamp(example.due) + '，计划于 ' + stamp(example.finish) +
        ' 齐套（' + lateText(example) + '）。'
      break
    }
    default: return { answer: '当前批次没有该指标的定义，请核对排产概况中的指标名称。', followups: tips }
  }
  return { answer: metricDefinitions[value] + data, followups }
}

// 只格式化本页的工序顺序。限制展示长度，任务总数始终按完整记录计算。
function stageSequence(stages) {
  const ordered = [...stages.values()].sort((a, b) => a.order - b.order)
  let text = ''
  for (const [i, stage] of ordered.entries()) {
    const chars = [...stage.code]
    const code = chars.length > 30 ? chars.slice(0, 30).join('') + '…' : stage.code
    const label = stage.count > 1 ? code + ' ×' + stage.count : code
    const separator = i === 0 ? '' : stage.order === ordered[i - 1].order ? ' / ' : ' → '
    if (i && text.length + separator.length + label.length > 80) {
      return text + ' …（另有 ' + (ordered.length - i) + ' 道）'
    }
    text += separator + label
  }
  return text
}

function partStages(plan) {
  const records = new Map()
  const codes = new Set()
  let multipleStages = false
  let multipleTasks = false
  for (const task of plan.tasks) {
    codes.add(task.code)
    let row = records.get(task.record)
    if (!row) {
      row = { part: task.part, record: task.record, stages: new Map(), count: 0 }
      records.set(task.record, row)
    }
    row.count++
    // 同一零件的相同序号和代码折叠展示。不同序号的同名工序保留各自的位置。
    const key = task.stage + ':' + task.code
    const stage = row.stages.get(key)
    if (stage) {
      stage.count++
      multipleTasks = true
    } else {
      row.stages.set(key, { order: task.stage, code: task.code, count: 1 })
      if (row.stages.size > 1) multipleStages = true
    }
  }
  const answer = (multipleStages ? '本批零件记录和工序并非一一对应，一条记录可以有多道工序。' : '这批每条零件记录恰好对应一道工序。') +
    records.size + ' 条零件记录涉及 ' + codes.size + ' 种工序，合计安排了 ' + plan.tasks.length + ' 项工序任务。' +
    (multipleTasks ? '同一道工序有多项任务时，× 后的数字表示任务数。' : '')
  return table(answer, ['零件号', '记录 ID', '工序顺序', '任务数'], [...records.values()],
    ['零件 ' + plan.stats.examplePart + ' 的排产明细', tips[0]],
    row => [row.part, row.record, stageSequence(row.stages), row.count],
    row => ({ part: row.part }))
}

function deliveries(plan, { kind, value }) {
  const byIndex = kind === 'batchGroup'
  const byOrder = kind === 'group' || byIndex
  const onTime = kind === 'ontime'
  const index = byIndex ? Number(value) : -1
  if (byIndex && (!Number.isInteger(index) || String(index) !== value || !plan.groups[index]))
    return { answer: '本批次未找到所选交付组，请重新选择。', followups: tips }
  const groups = byIndex ? [plan.groups[index]] :
    byOrder ? plan.groups.filter(g => value && same(g.business, value)) :
    plan.groups.filter(g => onTime ? g.finish <= g.due : isLate(g))
  groups.sort((a, b) => (b.finish - b.due) - (a.finish - a.due))
  if (!groups.length) {
    return { answer: byOrder ? '本批次未找到该业务单，请核对完整业务单号。' :
      onTime ? '本批次没有预计按期的交付组。' : '本批次没有预计延期的交付组。', followups: tips }
  }
  const counts = new Map(groups.map(g => [g, new Set()]))
  const last = new Map()
  const tied = new Set()
  for (const t of plan.tasks) {
    const group = plan.groups[t.group]
    if (!counts.has(group)) continue
    counts.get(group).add(t.record)
    if (group.finish !== t.end) continue
    if (!last.has(group)) last.set(group, t.part)
    else if (last.get(group) !== t.part) tied.add(group)
  }
  const first = groups[0]
  let answer
  if (groups.length === 1 && (byOrder || onTime)) {
    answer = (onTime ? '唯一预计按期的交付组属于业务单 ' + first.business + '，交期为 ' :
      '业务单 ' + first.business + (byIndex ? ' 所选交付组的交期为 ' : ' 的交期为 ')) +
      stamp(first.due) + '，计划于 ' + stamp(first.finish) + ' 齐套（' + lateText(first) + '）。'
  } else if (byOrder) {
    answer = '业务单 ' + first.business + ' 包含 ' + groups.length + ' 个交付组。'
  } else if (onTime) {
    answer = '本批次有 ' + groups.length + ' 个交付组预计按期，按距交期的剩余时间从短到长排列。'
  } else {
    answer = '预计有 ' + uniqueCount(groups.map(g => g.business)) + ' 个业务单涉及延期，合计 ' +
      groups.length + ' 个交付组，按预计超期时长从高到低排列。'
  }
  return table(answer + ' 每组以最后一项任务的计划结束时间为齐套时间。',
    ['业务单号', '交期 T0', '计划齐套', '预计交付', '零件记录', '最晚完工零件之一'],
    groups, ['零件 ' + last.get(first) + ' 的排产明细', tips[0]],
    g => [g.business, stamp(g.due), stamp(g.finish), lateText(g), counts.get(g).size, last.get(g)],
    g => ({ group: g.business, part: tied.has(g) ? null : last.get(g), ...(byIndex ? { batchGroup: value } : {}) }))
}

function rankMachines(plan) {
  const counts = plan.machines.map(m => ({ ...m, count: 0, end: -Infinity }))
  for (const t of plan.tasks) {
    const m = counts[t.machine]
    m.count++
    m.end = Math.max(m.end, t.end)
  }
  const ranked = counts.filter(m => m.count).sort((a, b) => b.count - a.count)
  const top = ranked[0]
  return table('任务数最多的设备为 ' + ranked.filter(m => m.count === top.count).map(m => m.name).slice(0, 5).join('、') +
    '，共 ' + top.count + ' 项/台。按任务数降序排列，任务数不能代表设备利用率。',
    ['设备', '任务数', '最晚计划结束', '设备 ID'], ranked,
    ['设备 ' + top.name + ' 排了哪些任务？', tips[0]],
    m => [m.name, m.count, stamp(m.end), m.id], m => ({ machine: m.id }))
}

// 只聚合本次要比较的对象。单任务沿用原始对象，排序不改变快照中的顺序。
function rankingRows(plan, entity, metric) {
  if (entity === 'task') return plan.tasks.slice()
  const grouped = new Map()
  if (entity === 'machine' && metric === 'count') {
    for (const machine of plan.machines.keys()) grouped.set(machine, { machine, count: 0 })
  }
  for (const t of plan.tasks) {
    const key = entity === 'part' ? t.record : t[entity]
    let row = grouped.get(key)
    if (!row) {
      row = entity === 'part' ? { part: t.part, record: key, group: t.group, count: 0 } : { [entity]: key, count: 0 }
      grouped.set(key, row)
    }
    row.start = Math.min(row.start ?? t.start, t.start)
    row.end = Math.max(row.end ?? t.end, t.end)
    row.count++
  }
  return [...grouped.values()]
}

function duration(ms) {
  const hours = Math.floor(ms / 3600000)
  const minutes = Math.floor(ms / 60000) % 60
  const seconds = ms % 60000 / 1000
  return [hours && hours + ' 小时', minutes && minutes + ' 分钟', seconds && seconds + ' 秒'].filter(Boolean).join(' ')
}

function rank(plan, { entity, metric, order, limit = 1 }) {
  const names = { part: '零件记录', group: '交付组', task: '任务', machine: '设备' }
  const end = { part: '计划完工', group: '计划齐套', task: '计划结束', machine: '计划结束' }
  const labels = { finish: end[entity] + '时间', due: '交期', delay: '预计超期时长', start: '计划开始时间', count: '任务数' }
  if (!Object.keys(names).includes(entity) || !Object.keys(labels).includes(metric) || !['asc', 'desc'].includes(order))
    return { answer: '请选择零件、交付组、任务或设备，并指定支持的排序指标和方向。' }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    return { answer: '排名数量须为 1 至 100 的整数。' }
  if (entity === 'machine' && (metric === 'due' || metric === 'delay'))
    return { answer: '设备没有独立交期，无法按交期或预计超期时长排名。可按设备的任务数、计划开始或结束时间查询。' }
  if (entity === 'task' && metric === 'count')
    return { answer: '单项任务不能按任务数排名。可比较各零件记录、交付组或设备的任务数。' }

  const group = r => plan.groups[r.group]
  const machine = r => plan.machines[r.machine]
  const score = {
    finish: r => r.end, start: r => r.start, count: r => r.count,
    due: r => group(r).due, delay: r => r.end - group(r).due,
  }[metric]
  const description = {
    part: '按记录 ID 区分同号零件，每条记录取全部任务中最晚的计划结束时间作为零件计划完工时间。',
    group: '同一业务单的不同交付组分别统计，组内最晚的任务计划结束时间为计划齐套时间。',
    task: '按任务 ID 逐项比较，拆分的任务分别统计。',
    machine: metric === 'count' ? '按设备 ID 统计，含未排任务的设备。任务数不能代表设备利用率。' :
      '只统计已排任务的设备，每台取最早的计划开始时间和最晚的计划结束时间。',
  }[entity] + (metric === 'start' && ['part', 'group'].includes(entity) ? '计划开始取最早的任务开始时间。' : '') +
    (metric === 'delay' ? '仅比较预计超期项，超期时长为' + end[entity] + '时间减所属交付组交期。' :
      metric === 'due' && entity !== 'group' ? '交期取所属交付组的交期。' : '')
  let rows = rankingRows(plan, entity, metric)
  if (metric === 'delay') rows = rows.filter(r => score(r) > 0)
  if (!rows.length) return { answer: '本批次没有预计超期的' + names[entity] + '。' + description, followups: tips }

  // 比较原始毫秒值或任务数。查极值时只需扫描，查前 N 项才排序并向后保留边界并列项。
  const asc = order === 'asc'
  const compare = (a, b) => asc ? score(a) - score(b) : score(b) - score(a)
  if (limit === 1) {
    const top = rows.reduce((a, b) => compare(a, b) <= 0 ? a : b)
    rows = rows.filter(r => score(r) === score(top))
  } else {
    rows.sort(compare)
    let size = Math.min(rows.length, limit)
    const cutoff = score(rows[size - 1])
    while (size < rows.length && score(rows[size]) === cutoff) size++
    rows.length = size
  }

  const first = rows[0]
  const best = score(first)
  const extreme = metric === 'count' ? (asc ? '最少' : '最多') :
    metric === 'delay' ? (asc ? '最短' : '最长') : (asc ? '最早' : '最晚')
  const value = metric === 'count' ? best + ' 项' : metric === 'delay' ? duration(best) : stamp(best)
  const identify = {
    part: r => '零件 ' + r.part + '（记录 ' + r.record + '）',
    group: r => '业务单 ' + group(r).business + ' 的交付组',
    task: r => '任务 ' + r.id + '（零件 ' + r.part + '）',
    machine: r => '设备 ' + machine(r).name + '（' + machine(r).id + '）',
  }[entity]
  const size = rows.length
  const tied = rows.some((row, i) => i > 0 && score(rows[i - 1]) === score(row))
  const unit = { part: '条', group: '个', task: '项', machine: '台' }[entity]
  let lead
  if (size === 1) lead = '本批次' + labels[metric] + extreme + '的是' + identify(first) + '，' + labels[metric] + '为 ' + value + '。'
  else if (limit === 1) lead = '本批次' + labels[metric] + extreme + '的有 ' + size + ' ' + unit + names[entity] + '并列，均为 ' + value + '。'
  else lead = '本批次' + names[entity] + '按' + labels[metric] + (asc ? '升序' : '降序') + '排列，' + extreme + '为 ' + value + '。' +
    '取前 ' + limit + ' 项，' + (tied ? '并列项全部保留，' : '') + '共列出 ' + size + ' 项。'
  const answer = lead + description
  const dates = ['计划开始', end[entity], '交期 T0', ...(metric === 'delay' ? ['预计超期时长'] : [])]
  const times = r => [stamp(r.start), stamp(r.end), stamp(group(r).due), ...(metric === 'delay' ? [duration(score(r))] : [])]
  const groupRef = r => ({ group: group(r).business, batchGroup: String(r.group) })
  const partRef = r => ({ ...groupRef(r), part: r.part, record: r.record })
  switch (entity) {
    case 'part':
      return table(answer, ['零件号', '记录 ID', '业务单号', ...dates, '任务数'], rows, tips,
        r => [r.part, r.record, group(r).business, ...times(r), r.count], partRef)
    case 'group':
      return table(answer, ['业务单号', ...dates, '任务数'], rows, tips,
        r => [group(r).business, ...times(r), r.count], groupRef)
    case 'task':
      return table(answer, ['任务 ID', '零件号', '记录 ID', '业务单号', '工序序号', '工序', '设备', ...dates], rows, tips,
        t => [t.id, t.part, t.record, group(t).business, t.stage, t.code, machine(t).name, ...times(t)],
        t => ({ ...partRef(t), task: t.id, machine: machine(t).id, process: t.code }))
    case 'machine':
      return table(answer, ['设备', '设备 ID', '任务数', '最早计划开始', '最晚计划结束'], rows, tips,
        r => [machine(r).name, machine(r).id, r.count, r.count ? stamp(r.start) : '—', r.count ? stamp(r.end) : '—'],
        r => ({ machine: machine(r).id }))
  }
}

function details(plan, intent, question, selected) {
  const { kind, value } = intent
  const byPart = kind === 'part' || kind === 'record'
  let tasks
  let title
  if (kind === 'task') {
    title = '所选任务 ' + selected.id
    tasks = [selected]
  } else if (byPart) {
    const exact = kind === 'record'
    title = (exact ? '零件记录 ' : '零件 ') + value
    tasks = plan.tasks.filter(t => exact ? t.record === value : same(t.part, value))
  } else if (kind === 'machine') {
    const machines = plan.machines.filter(m => same(m.id, value) || same(m.name, value))
    if (machines.length > 1) return table('有重名设备，请用设备 ID 再查一次。', ['设备', '设备 ID'],
      machines, machines.slice(0, 3).map(m => '设备 ' + m.id + ' 的任务'),
      m => [m.name, m.id], m => ({ machine: m.id }))
    title = '设备 ' + (machines[0]?.name || value)
    tasks = plan.tasks.filter(t => plan.machines[t.machine] === machines[0])
  } else {
    title = '工序 ' + value
    tasks = plan.tasks.filter(t => same(t.code, value))
  }
  if (!tasks.length) return { answer: '本批次未查到' + title + '的排产任务，请核对完整编号或名称。', followups: tips }

  const records = uniqueCount(tasks.map(t => t.record))
  const multiple = byPart && records > 1
  let note = ''
  if (byPart && !multiple) {
    const g = plan.groups[tasks[0].group]
    const end = tasks.reduce((last, t) => Math.max(last, t.end), -Infinity)
    note = ' 该零件计划于 ' + stamp(end) + ' 完工。所属交付组交期为 ' + stamp(g.due) +
      '，预计 ' + stamp(g.finish) + ' 齐套（' + lateText(g) + '）。'
    if (kind === 'record') note += ' 对应记录 ' + value + '，业务单 ' + g.business + '。'
  }
  if (multiple) note = ' 同号零件有 ' + records + ' 条记录，已按记录区分。'
  const codes = processIn(question, plan)
  if (codes.length && kind !== 'process' && kind !== 'task') {
    tasks = tasks.filter(t => codes.includes(t.code))
    title += ' 的 ' + codes.join('、') + ' 工序'
  }
  if (intent.stage !== undefined) {
    tasks = tasks.filter(t => t.stage === intent.stage)
    title += ' 第 ' + intent.stage + ' 道'
  }
  const day = question.match(/\b\d{4}-\d\d-\d\d\b/)?.[0]
  if (day) {
    const start = Date.parse(day + 'T00:00:00Z')
    if (!Number.isFinite(start) || !stamp(start).startsWith(day)) return { answer: '请核对日期。' }
    tasks = tasks.filter(t => t.start < start + 86400000 && t.end > start)
    title += ' 在 ' + day
  }
  if (!tasks.length) return { answer: title + ' 没有符合条件的任务。', followups: tips }
  tasks.sort((a, b) => byPart
    ? a.record.localeCompare(b.record) || a.stage - b.stage || a.start - b.start
    : a.start - b.start || a.end - b.end)
  const deviceCount = uniqueCount(tasks.map(t => t.machine))
  const first = tasks[0]
  if (selected) {
    const group = plan.groups[selected.group]
    const end = plan.tasks.reduce((last, t) =>
      t.record === selected.record ? Math.max(last, t.end) : last, selected.end)
    note = ' 对应任务 ' + selected.id + '。该零件计划于 ' + stamp(end) +
      ' 完工，业务单 ' + group.business + ' 所属交付组预计 ' + stamp(group.finish) + ' 齐套。'
  }
  const followups = byPart
    ? ['设备 ' + plan.machines[first.machine].name + ' 排了哪些任务？', '业务单 ' + plan.groups[first.group].business + ' 的交期']
    : ['零件 ' + first.part + ' 的排产明细', tips[0]]
  const lead = tasks.length === 1
    ? '零件 ' + first.part + ' 的第 ' + first.stage + ' 道工序 ' + first.code +
      ' 计划于 ' + stamp(first.end) + ' 结束，在 ' + plan.machines[first.machine].name +
      ' 加工，开始时间为 ' + stamp(first.start) + '。'
    : title + '，共 ' + tasks.length + ' 项计划任务，涉及 ' + deviceCount + ' 台设备。'
  return table(lead + note,
    [...(multiple ? ['记录 ID'] : []), '零件号', '工序序号', '工序', '设备', '计划开始', '计划结束'],
    tasks, followups, t => [...(multiple ? [t.record] : []), t.part, t.stage, t.code,
      plan.machines[t.machine].name, stamp(t.start), stamp(t.end)],
    t => ({ ...(kind === 'record' ? { record: t.record, batchGroup: String(t.group) } : {}),
      part: t.part, group: plan.groups[t.group].business, task: t.id,
      process: t.code, machine: plan.machines[t.machine].id }))
}

function compare({ plan, previous }) {
  if (!previous) return { answer: '没有可供对比的更早批次，请选择本厂区有历史记录的批次。', followups: tips }
  const { meta, plan: old } = previous()
  const prior = new Map()
  for (const task of old.tasks) prior.set(task.id, task)
  let shared = 0, moved = 0, retimed = 0
  for (const t of plan.tasks) {
    const before = prior.get(t.id)
    if (!before) continue
    shared++
    if (plan.machines[t.machine].id !== old.machines[before.machine].id) moved++
    if (t.start !== before.start || t.end !== before.end) retimed++
  }
  return table('与同厂区上一批 ' + meta.id + '（' + meta.asOf + '，' + meta.source + '）相比，新增 ' +
    (plan.tasks.length - shared) + ' 项任务，移除 ' + (old.tasks.length - shared) + ' 项。按任务 ID 匹配到 ' +
    shared + ' 项，其中 ' + moved + ' 项更换设备，' + retimed + ' 项起止时间有变化。两类变化可重叠。',
    ['指标', '上一批', '本批'], [
      ['任务', old.tasks.length, plan.tasks.length], ['零件记录', old.stats.partCount, plan.stats.partCount],
      ['已排任务的设备', old.stats.machineCount, plan.stats.machineCount],
      ['交付组', old.groups.length, plan.groups.length], ['预计延期组', countLate(old), countLate(plan)],
    ], tips)
}

/** 厂区与版本由 HTTP 层鉴权并锁定。capture 只在本地接收本页逐行引用，不写入响应。 */
export function answerFor(snapshot, question, intent, capture) {
  return render(query(snapshot, question, intent), question, snapshot.plan, capture)
}

function query(snapshot, question, intent) {
  const { plan } = snapshot
  if (intent.kind !== 'refuse' && /今天|今日|明天|明日|昨天|昨日|本周|下周|上周|本月|下月|本日/.test(question))
    return { answer: '请用具体日期搭配零件号、设备名或工序代码查询，例如“' + plan.stats.exampleMachine + ' ' +
      plan.baseTime.slice(0, 10) + ' 排了哪些任务？”。按厂区当地时间筛选。' }
  const dates = question.match(/\b\d{4}-\d\d-\d\d\b/g) || []
  if (intent.kind !== 'refuse' && dates.length &&
      (!['part', 'record', 'machine', 'process', 'task'].includes(intent.kind) || dates.length > 1))
    return { answer: '日期筛选暂只支持单日查询，请同时写明一个零件号、设备名或工序代码。' }
  switch (intent.kind) {
    case 'summary': return summary(plan)
    case 'metric': return metric(plan, intent.value)
    case 'partStages': return partStages(plan)
    case 'late':
    case 'ontime':
    case 'batchGroup':
    case 'group': return deliveries(plan, intent)
    case 'rank': return rank(plan, intent)
    case 'machines': return rankMachines(plan)
    case 'compare': return compare(snapshot)
    case 'part':
    case 'record':
    case 'machine':
    case 'task':
    case 'process': return details(plan, intent, question, snapshot.selected)
    case 'refuse': return { answer: '我只查询所选批次的排产业务数据，无法解释算法、推断排产原因、查看实际进度或修改计划。', followups: tips }
    default: return { answer: '我是 APS-Copilot。当前批次有 ' + plan.stats.partCount + ' 条零件记录、' +
      plan.stats.taskCount + ' 项任务。可以查排产明细、交付风险，也可以按时间或任务数给整批数据排序。',
      followups: tips }
  }
}
