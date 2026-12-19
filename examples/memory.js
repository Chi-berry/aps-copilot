// npm run memory -- --live 手动调用 DeepSeek，额外加 --sites 测多厂区并发。
// 仅使用内置合成数据，只测服务子进程，不主动 GC。
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deepseekModel } from '../src/deepseek-key.js'
import { runSites, siteCount, users } from './sites-memory.js'

const host = '127.0.0.1'
const details = 1
const comparisons = 1
const multi = process.argv.includes('--sites')
const expectedCalls = multi ? 2 * users : details + comparisons + 1
const token = () => randomBytes(32).toString('hex')

function synthetic(prefix = 'AX') {
  const machines = Array.from({ length: 160 }, (_, i) => ({ id: 'M' + i, name: '设备-' + i }))
  const groups = Array.from({ length: 900 }, (_, i) => ({
    business_id: 'SO-' + (10000 + i), due_ms: (Math.floor(i / 10) + 1) * 7_200_000,
  }))
  const codes = ['NC', 'EDM', 'QC', 'PACK']
  const tasks = Array.from({ length: 14400 }, (_, i) => {
    const part = Math.floor(i / 4)
    const stage = i % 4
    const start = (Math.floor(part / 40) * 4 + stage) * 1_800_000
    return {
      task_id: 'T' + i, record_id: 'R' + part, part_code: prefix + '-' + (10001 + part),
      code: codes[stage], stage_order: stage + 1, machine: stage * 40 + part % 40,
      group: Math.floor(part / 4), start_ms: start, end_ms: start + 1_800_000,
    }
  })
  return { schema: 1, base_time: '2026-12-18 08:00:00', machines, groups, tasks }
}

async function measure(dir) {
  const model = deepseekModel(process.env, true)
  const sites = Array.from({ length: multi ? siteCount : 1 }, (_, i) => {
    const id = multi ? 'bench' + (i + 1) : 'bench'
    return { id, name: id, readToken: token(), pushToken: token(), historyToken: token() }
  })
  const file = join(dir, 'sites.json')
  writeFileSync(file, JSON.stringify({ sites }), { mode: 0o600 })
  const probe = createServer().listen(0, host)
  await once(probe, 'listening')
  const port = probe.address().port
  await probe[Symbol.asyncDispose]()

  const agent = new Agent({ keepAlive: true })
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)])
  const child = fork(new URL(import.meta.url), ['--server', '--live', ...(multi ? ['--sites'] : [])], {
    silent: true, execArgv: ['--max-old-space-size=2048'],
    env: { SystemRoot: process.env.SystemRoot, APS_HOST: host, PORT: String(port), APS_CONFIG: file, APS_DATA_DIR: dir,
      DEEPSEEK_API_KEY: model.key,
    },
  })
  child.stderr.resume()
  const closed = new Promise(resolve => {
    child.once('exit', resolve)
    child.once('error', resolve)
  }).then(() => stop.abort())
  const cancel = () => stop.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  async function sample() {
    const reading = once(child, 'message', { signal })
    child.send('sample')
    return (await reading)[0]
  }
  async function post(path, key, payload) {
    const req = request({ agent, host, port, path, signal, method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    })
    const response = once(req, 'response')
    req.end(JSON.stringify(payload))
    const [res] = await response
    let body = ''
    for await (const chunk of res.setEncoding('utf8')) body += chunk
    if (res.statusCode !== (path === '/api/runs' ? 201 : 200)) {
      throw Object.assign(new Error('HTTP ' + res.statusCode), { status: res.statusCode })
    }
    return JSON.parse(body)
  }
  async function push(site, schedule) {
    const prior = { siteId: site.id, runId: 'A', source: 'demo', asOf: '2026-12-18 08:00:00', schedule }
    const current = { ...prior, runId: 'B', asOf: '2026-12-18 09:00:00' }
    for (const run of [prior, current]) {
      const result = await post('/api/runs', site.pushToken, run)
      if (!result.created || result.run.id !== run.runId || result.run.taskCount !== schedule.tasks.length) throw new Error()
    }
    return { prior, current }
  }
  try {
    // server.js 只在成功绑定本机端口后输出启动信息。
    await once(child.stdout, 'data', { signal })
    if (multi) return await runSites({ sites, synthetic, push, post, sample, token })
    const [site] = sites
    const schedule = synthetic()
    const report = { bytes: Buffer.byteLength(JSON.stringify(schedule)), tasks: schedule.tasks.length,
      details, comparisons, idle: await sample() }
    const { prior, current } = await push(site, schedule)
    report.loaded = await sample()
    const part = schedule.tasks[0].part_code.trim()
    const query = { siteId: site.id, runId: current.runId, previousRunId: prior.runId, conversationId: token() }
    for (let i = 0; i < details; i++) {
      const result = await post('/api/ask', site.readToken, { ...query, question: '零件 ' + part + ' 的排产明细' })
      if (result.source.runId !== current.runId || !result.rows[0].includes(part)) throw new Error()
    }
    report.afterDetails = await sample()
    const compare = { ...query, question: '与上次排产相比有什么变化？' }
    function verify(result) {
      const row = result.rows.find(r => r[0] === '任务')
      if (result.source.runId !== current.runId || Number(row[1]) !== report.tasks || Number(row[2]) !== report.tasks) {
        throw new Error()
      }
    }
    for (let i = 0; i < comparisons; i++) verify(await post('/api/ask', site.readToken, compare))
    report.afterCompare = await sample()
    verify(await post('/api/ask-history', site.historyToken, { ...compare, current, prior }))
    report.afterHistory = await sample()
    report.model = report.afterHistory.model
    report.peakRss = report.afterHistory.peakRss
    report.passed = report.model.calls === expectedCalls
    return report
  } finally {
    agent.destroy()
    if (child.connected) child.disconnect()
    const force = setTimeout(() => child.kill('SIGKILL'), 3000)
    await closed
    clearTimeout(force)
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

if (!process.argv.includes('--live')) {
  console.error('未启动基准。真实 DeepSeek 调用会计费。npm run memory -- --live 预计 ' +
    (details + comparisons + 1) + ' 次，另加 --sites 将改为 ' + users + ' 人并发、预计 ' + (2 * users) + ' 次。')
  process.exitCode = 1
} else if (process.send && process.argv[2] === '--server') {
  // 只统计真实上游请求，不保留请求头、问题或响应内容。
  const send = globalThis.fetch
  const model = { calls: 0, peakConcurrent: 0, rateLimited: 0 }
  let active = 0
  globalThis.fetch = async (url, options) => {
    if (url !== 'https://api.deepseek.com/chat/completions') throw new Error('基准仅允许官方 DeepSeek 接口。')
    if (model.calls >= expectedCalls) throw new Error('已达到本次基准的 DeepSeek 请求上限。')
    model.calls++
    model.peakConcurrent = Math.max(model.peakConcurrent, ++active)
    try {
      const response = await send(url, options)
      if (response.status === 429) model.rateLimited++
      return response
    } finally {
      active--
    }
  }
  process.on('message', () => {
    const { rss, heapUsed } = process.memoryUsage()
    // maxRSS 是子进程启动以来的累计峰值，Node 的原始单位为 KiB。
    process.send({ rss, heapUsed, peakRss: process.resourceUsage().maxRSS * 1024, model })
  })
  process.once('disconnect', () => process.emit('SIGTERM'))
  await import('../src/server.js')
} else {
  console.error('即将使用合成排产数据' + (multi ? '进行 ' + users + ' 人并发问答' : '进行串行问答') +
    '，预计调用官方 DeepSeek ' + expectedCalls + ' 次，将按实际用量计费。')
  const dir = mkdtempSync(join(tmpdir(), 'aps-memory-'))
  try {
    const report = await measure(dir)
    console.log(JSON.stringify(report))
    if (!report.passed) process.exitCode = 1
  } catch {
    console.error('在线基准未完成，请检查 DeepSeek 密钥、余额、网络及服务依赖。已发出的请求可能计费。')
    process.exitCode = 1
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}
