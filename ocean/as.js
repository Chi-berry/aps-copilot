import { timingSafeEqual } from 'node:crypto'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'

const minute = 60_000
const maxBody = 128 * 1024

class InputError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function check(ok, message, status = 400) {
  if (!ok) throw new InputError(message, status)
}

function text(value) {
  check(typeof value === 'string' && value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value),
    '缺少有效的编号、名称或工序代码。')
  return value.trim()
}

function list(value) {
  check(Array.isArray(value) && value.length && value.every(item => item && typeof item === 'object'),
    '设备、工单、零件和工序均须提供非空列表。')
  return value
}

function unique(value, seen) {
  const id = text(value)
  check(!seen.has(id), '设备、工单或零件记录 ID 重复。')
  seen.add(id)
  return id
}

/** 供 Ocean 模拟数据库初始化使用，所有时间均为相对厂区基准时间的分钟数。 */
export function demoInput(siteId) {
  check(siteId === 'east' || siteId === 'west', '未知演示厂区。')
  const east = siteId === 'east'
  const machines = [
    ['NC', '加工中心'], ['EDM', '放电机'], ['QC', '检测台'], ['NC', '加工中心'], ['EDM', '放电机'],
  ].map(([code, name], i) => {
    const number = String((east ? 1 : 11) + i).padStart(2, '0')
    return { id: 'M' + number, name: name + '-' + number, code }
  })
  const orders = [180, 420, 360, 600, 525, 960].map((dueMinutes, i) => ({
    id: 'SO-' + ((east ? 1001 : 3001) + i),
    dueMinutes,
    parts: [0, 1].map(j => {
      const n = i * 2 + j
      const variant = n + (east ? 0 : 1)
      return {
        id: siteId + '-R' + (n + 1),
        partCode: (east ? 'AX-' : 'ZX-') + ((east ? 101 : 301) + n),
        operations: [
          { code: 'NC', minutes: 40 + 10 * (variant % 3) },
          { code: 'EDM', minutes: 80 + 15 * (variant % 4) },
          { code: 'QC', minutes: 20 + 5 * (variant % 3) },
        ],
      }
    }),
  }))
  return { siteId, baseTime: '2026-12-18 08:00:00', machines, orders }
}

/** 仅作演示。按来单顺序逐工序分配最早空闲的同类设备，任务 ID 与所用设备、版本无关。 */
export function calculateSchedule(request) {
  const { siteId, revision, input } = request ?? {}
  check((siteId === 'east' || siteId === 'west') && input?.siteId === siteId, '厂区与工单不匹配。')
  check(Number.isSafeInteger(revision) && revision > 0, 'revision 必须为正整数。')
  const base = input.baseTime
  check(typeof base === 'string', '缺少排产基准时间。')
  const timestamp = Date.parse(base.replace(' ', 'T') + 'Z')
  check(Number.isFinite(timestamp) && new Date(timestamp).toISOString().replace('T', ' ').slice(0, 19) === base,
    'baseTime 需要有效的 YYYY-MM-DD HH:mm:ss 时间。')
  function offset(minutes) {
    check(Number.isSafeInteger(minutes), '时间偏移必须为整数分钟。')
    const ms = minutes * minute
    check(timestamp + ms >= -62167219200000 && timestamp + ms <= 253402300799999,
      '交期或排程时间超出有效范围。')
    return ms
  }

  const machineIds = new Set()
  const byCode = new Map()
  const machines = list(input.machines).map((machine, index) => {
    const code = text(machine.code)
    if (!byCode.has(code)) byCode.set(code, [])
    byCode.get(code).push(index)
    return { id: unique(machine.id, machineIds), name: text(machine.name) }
  })
  const available = machines.map(() => 0)
  // 不同版本模拟首台设备开班点检时长变化，所有任务仍按原工时加工。
  available[0] = ((revision - 1) % 6) * 15
  const recordIds = new Set()
  const orderIds = new Set()
  const tasks = []
  const groups = list(input.orders).map((order, group) => {
    const business_id = unique(order.id, orderIds)
    const due_ms = offset(order.dueMinutes)
    let finish_ms = 0
    for (const part of list(order.parts)) {
      const record_id = unique(part.id, recordIds)
      const part_code = text(part.partCode)
      let ready = 0
      for (const [index, operation] of list(part.operations).entries()) {
        const code = text(operation.code)
        const candidates = byCode.get(code)
        check(candidates, '工序没有可用的同类设备。')
        check(Number.isSafeInteger(operation.minutes) && operation.minutes > 0, '工时必须为正整数分钟。')
        const machine = candidates.reduce((a, b) => available[a] <= available[b] ? a : b)
        const start = Math.max(ready, available[machine])
        ready = start + operation.minutes
        available[machine] = ready
        const end_ms = offset(ready)
        tasks.push({
          task_id: record_id + '-' + (index + 1), record_id, part_code, code, stage_order: index + 1,
          group, machine, start_ms: offset(start), end_ms,
        })
        finish_ms = Math.max(finish_ms, end_ms)
      }
    }
    return { business_id, due_ms, finish_ms }
  })
  return { schema: 1, base_time: base, machines, groups, tasks }
}

async function readInput(req) {
  check(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '') && !req.headers['content-encoding'],
    '请使用未压缩的 application/json。', 415)
  check(Number(req.headers['content-length'] ?? 0) <= maxBody, '模拟工单过大。', 413)
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    check(size <= maxBody, '模拟工单过大。', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new InputError('无法解析 UTF-8 JSON。', 400)
  }
}

/** 返回尚未监听的 AS 服务。部署时提供 TLS 证书和私钥，本机测试可用 HTTP。 */
export function createAsServer({ token, tls }) {
  check(typeof token === 'string' && /^[!-~]+$/.test(token), '需要非空的 AS 服务口令。')
  const secret = Buffer.from(token)
  async function handle(req, res) {
    function reply(status, body) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/healthz') return reply(200, { ok: true })
      check(req.method === 'POST' && req.url === '/as/schedule', '接口不存在。', 404)
      const supplied = Buffer.from(/^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '')
      check(secret.length === supplied.length && timingSafeEqual(secret, supplied), 'AS 服务鉴权失败。', 401)
      reply(200, { schedule: calculateSchedule(await readInput(req)) })
    } catch (error) {
      if (!req.complete) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      if (error instanceof InputError) return reply(error.status, { error: error.message })
      reply(500, { error: '模拟排产失败。' })
    }
  }
  return tls ? https(tls, handle) : http(handle)
}
