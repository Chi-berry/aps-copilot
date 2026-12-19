/** 只从排程结果挑出业务字段。严禁把原始响应、鉴权信息或求解日志写入缓存。 */
export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function check(ok, message, status) {
  if (!ok) throw new RequestError(message, status)
}

export function label(value, name, limit = 120) {
  check(typeof value === 'string' && value.trim().length && value.length <= limit &&
    !/[\x00-\x1f\x7f]/.test(value), name + ' 必须是非空单行文本，最多 ' + limit + ' 个字符')
  return value.trim()
}

export function identifier(value, field) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(value),
    field + ' 需要 1–64 位字母、数字、下划线、短横线或非首位的点')
  return value
}

// 用 UTC 算术保存厂区墙钟值。服务器时区不会改变用户看到的时间。
export function stamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ').replace(/(\.000)?Z$/, '')
}

export function wallTime(value, name) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value),
    name + ' 需要 YYYY-MM-DD HH:mm:ss 格式的厂区本地时间')
  const ms = Date.parse(value.replace(' ', 'T') + 'Z')
  check(Number.isFinite(ms) && stamp(ms) === value, name + ' 不是有效日期')
  return ms
}

function list(value, name) {
  check(Array.isArray(value) && value.length && value.every(row => row && typeof row === 'object'),
    name + ' 需要非空对象数组')
  return value
}

function unique(set, id, name) {
  check(!set.has(id), name + ' 重复')
  set.add(id)
  return id
}

export function normalizePlan(input) {
  check(input?.schema === 1,
    '需要 schema 1 排程结果（schedule.json）。仅有 input_data 无法确定设备和时间。')
  const base = wallTime(input.base_time, 'base_time')
  function absolute(ms, field) {
    check(Number.isSafeInteger(ms) && Number.isSafeInteger(base + ms) &&
      base + ms >= -62167219200000 && base + ms <= 253402300799999, field + ' 需要有效的毫秒偏移')
    return base + ms
  }

  const machineIds = new Set()
  const machines = list(input.machines, 'machines').map(m => ({
    id: unique(machineIds, label(m.id, 'machines.id'), 'machines.id'),
    name: label(m.name, 'machines.name'),
  }))
  const groups = list(input.groups, 'groups').map(g => ({
    business: label(g.business_id, 'business_id'),
    due: absolute(g.due_ms, 'due_ms'),
    finish: null,
  }))
  const records = new Map()
  const taskIds = new Set()
  const used = new Set()
  const tasks = list(input.tasks, 'tasks').map((t, i) => {
    const field = 'tasks[' + i + ']'
    check(Number.isInteger(t.machine) && machines[t.machine], field + '.machine 不是设备下标')
    check(Number.isInteger(t.group) && groups[t.group], field + '.group 不是交付组下标')
    check(Number.isSafeInteger(t.stage_order) && t.stage_order >= 0, field + '.stage_order 无效')
    const start = absolute(t.start_ms, field + '.start_ms')
    const end = absolute(t.end_ms, field + '.end_ms')
    check(start <= end, field + ' 的结束时间早于开始时间')
    const group = groups[t.group]
    group.finish = group.finish === null ? end : Math.max(end, group.finish)
    const record = label(t.record_id, field + '.record_id')
    const part = label(t.part_code, field + '.part_code')
    const existing = records.get(record)
    check(!existing || (existing.part === part && existing.group === t.group),
      field + ' 的 record_id 与已有零件号或交付组不一致')
    records.set(record, { part, group: t.group })
    used.add(t.machine)
    return {
      id: unique(taskIds, label(t.task_id, field + '.task_id'), field + '.task_id'),
      record, part, code: label(t.code, field + '.code'), stage: t.stage_order,
      group: t.group, machine: t.machine, start, end,
    }
  })

  groups.forEach((group, i) => {
    const declared = input.groups[i].finish_ms
    check(group.finish !== null, '交付组 ' + i + ' 没有对应任务')
    if (declared !== undefined) {
      check(group.finish === absolute(declared, 'finish_ms'), '交付组 ' + i + ' 完工时间与任务明细不一致')
    }
  })
  const stats = {
    partCount: records.size, taskCount: tasks.length, machineCount: used.size,
    examplePart: tasks[0].part, exampleMachine: machines[tasks[0].machine].name,
  }
  return { baseTime: input.base_time, machines, groups, tasks, stats }
}
