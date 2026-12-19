import { stamp } from './schedule.js'
import { metricDefinitions } from './metrics.js'

// 这里仅解析模型提交的结构化引用。
const primary = { ontime: 'group', late: 'group', group: 'group', machines: 'machine',
  partStages: 'part', part: 'part', machine: 'machine', process: 'process', task: 'task',
  record: 'part', batchGroup: 'group' }
export const targets = ['subject', 'part', 'group', 'task', 'machine', 'process']
const precise = { part: 'record', group: 'batchGroup' }
const clarify = () => ({ kind: 'clarify' })

// 本地数据只用作值。发给模型的字段名称必须由应用定义。
const measures = {
  零件记录: ['零件记录数', '任务数'], 任务: ['任务数', '零件记录数'],
  已排任务的设备: ['有任务的设备数', '设备清单总数'],
  交付组: ['业务单数', '交付组数'], 按期交付组: ['交付组数', '按期组数'],
  预计按期率: ['按期组数', '交付组数', '预计按期率'], 预计延期组: ['交付组数', '延期组数'],
  排程基准时间: ['排程基准时间'], 计划齐套: ['最晚计划齐套时间'], 交期: ['最早交期'],
}
function factsFor(plan, { kind, value }, result) {
  const { columns = [], rows = [] } = result
  if (kind === 'metric' || kind === 'summary' || kind === 'partStages') {
    const { partCount, taskCount, machineCount } = plan.stats
    const total = plan.groups.length
    const late = plan.groups.reduce((n, g) => n + Number(g.finish > g.due), 0)
    const fields = {
      零件记录数: partCount, 任务数: taskCount, 有任务的设备数: machineCount, 设备清单总数: plan.machines.length,
      业务单数: new Set(plan.groups.map(g => g.business)).size, 交付组数: total,
      按期组数: total - late, 延期组数: late, 预计按期率: ((total - late) / total * 100).toFixed(1) + '%',
      排程基准时间: plan.baseTime, 最晚计划齐套时间: stamp(plan.groups.reduce((end, g) => Math.max(g.finish, end), -Infinity)),
    }
    if (kind === 'partStages') fields.工序种类数 = new Set(plan.tasks.map(t => t.code)).size
    if (kind === 'metric' && value === '交期') fields.最早交期 = stamp(plan.groups.reduce((t, g) => Math.min(t, g.due), Infinity))
    const keys = kind === 'metric' ? measures[value] : kind === 'partStages'
      ? ['零件记录数', '工序种类数', '任务数'] : Object.keys(fields)
    return Object.fromEntries(keys.map(key => [key, fields[key]]))
  }
  if (rows.length === 1) return Object.fromEntries(columns.map((c, i) => [c, rows[0][i]]))
  return {}
}

export function summarize({ plan }, intent, result, rowRefs = []) {
  const { kind, value } = intent
  if (['refuse', 'help', 'clarify'].includes(kind)) return
  const refs = {}
  // 保留原表的每个行号与空位，只有在找唯一对象时才去重。
  for (const type of [...targets, ...Object.values(precise)]) {
    if (rowRefs.some(row => Object.hasOwn(row, type))) refs[type] = rowRefs.map(row => row[type] ?? null)
  }
  const turn = { kind, refs, fields: factsFor(plan, intent, result), rows: rowRefs.length }
  if (kind === 'rank') {
    const { entity, metric, order, limit } = intent
    turn.ranking = { entity, metric, order, limit }
  }
  if (kind === 'metric' && Object.hasOwn(metricDefinitions, value)) turn.metric = value
  return turn
}

export function contextForModel(history) {
  return history.map((turn, index) => {
    const references = {}
    for (const type of targets) {
      const values = turn.refs[precise[type]] ?? turn.refs[type]
      if (!values) continue
      references[type] = values.includes(null) ? 'ambiguous' : new Set(values).size === 1 ? 'unique' : 'multiple'
    }
    return {
      offset: history.length - index, topic: turn.kind, primary: turn.ranking?.entity ?? primary[turn.kind],
      ranking: turn.ranking, metric: turn.metric,
      definition: turn.metric ? metricDefinitions[turn.metric].replace(/（[a-z_]+）/g, '') : undefined,
      references, rows: turn.rows, fields: Object.keys(turn.fields).map(field => '{' + field + '}'),
    }
  })
}

export function resolveTurn(history, offset, target, row) {
  if (!Number.isInteger(offset) || offset < 1 || offset > history.length || !targets.includes(target)) return clarify()
  const turn = history.at(-offset)
  if (target === 'subject' && turn.metric && row === undefined) return { kind: 'metric', value: turn.metric }
  const topic = target === 'subject' ? turn.ranking?.entity ?? primary[turn.kind] : target
  const type = turn.refs[precise[topic]] ? precise[topic] : topic
  const values = turn.refs[type]
  if (!values?.length) return clarify()
  if (row !== undefined && (!Number.isInteger(row) || row < 1 || row > values.length)) return clarify()
  const value = row === undefined ? (new Set(values).size === 1 ? values[0] : null) : values[row - 1]
  return value ? { kind: type, value } : clarify()
}

// 先验证模型生成的表达和字段，最后才代入本地数值。禁止模型直接提供编号和数字。
export function renderExplanation(turn, wording) {
  if (!turn || !wording || typeof wording !== 'string' || wording.length > 360) return
  let used = 0
  let invalid = false
  const prose = wording.replace(/\{([^{}]+)\}/gu, (_, field) => {
    if (!Object.hasOwn(turn.fields, field)) invalid = true
    used++
    return ''
  })
  const plain = prose.replace(/\bID\b/g, '')
  if (!used || invalid || /[\p{N}A-Za-z{}<>\x00-\x1f]|[二三四五六七八九十百千万亿两]+(?:条|台|项|个|组|件|小时|分|秒|点)/u.test(plain)) return
  return wording.replace(/\{([^{}]+)\}/gu, (_, field) => String(turn.fields[field])).trim()
}
