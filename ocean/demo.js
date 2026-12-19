import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ScheduleStore } from '../src/store.js'
import { createApp } from '../src/http.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { readSchedule, trialFile } from '../src/trial.js'
import { createAsServer } from './as.js'
import { localCertificate } from './tls.js'
import { OceanDb, trialView } from './db.js'
import { asClient, copilotClient } from './client.js'
import { createOcean } from './gateway.js'

const key = () => randomBytes(32).toString('base64url')
const site = (id, name) => ({ id, name, readToken: key(), pushToken: key(), historyToken: key() })

function loadTrial(file, store) {
  const schedule = readSchedule(file)
  const runId = 'TRIAL-' + createHash('sha256').update(JSON.stringify(schedule)).digest('hex').slice(0, 12)
  store.put({ siteId: 'trial', runId, asOf: schedule.base_time, source: 'trial', schedule })
}

/** 仅供本地使用。文件试排与模拟 AS 互斥，共用 Ocean 网关和问答服务。 */
export async function startDemo({ dir, port = 3090, keep = 5, host = '127.0.0.1', model, file }) {
  // Docker 内可监听容器网卡，由 Compose 限制只发布到宿主回环地址。
  const container = host === '0.0.0.0' && process.env.OCEAN_DEMO_HOST === host &&
    process.platform === 'linux' && existsSync('/.dockerenv') && Boolean(process.env.DEEPSEEK_API_KEY?.trim())
  if (host !== '127.0.0.1' && (file || !container)) throw new Error('试排仅允许本机访问，Docker 演示需配置 DEEPSEEK_API_KEY 并只映射宿主回环端口。')
  model ??= deepseekModel(process.env, true)
  if (model.provider !== 'deepseek' || !model.key) throw new Error('Ocean 演示必须配置 DeepSeek。')
  const sites = file ? [{ id: 'trial', name: '本机试排', readToken: key() }]
    : [site('east', '东区工厂'), site('west', '西区工厂')]
  if (!file) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const store = new ScheduleStore(file ? ':memory:' : join(dir, 'copilot.sqlite'), keep)
  let db, calculate
  const servers = []
  async function start(server, port = 0, address = '127.0.0.1') {
    server.listen(port, address)
    await once(server, 'listening')
    servers.push(server)
    return '127.0.0.1:' + server.address().port
  }
  async function close() {
    for (const server of servers.reverse()) await server[Symbol.asyncDispose]()
    store.close()
    db?.close?.()
  }
  try {
    if (file) {
      loadTrial(file, store)
      db = trialView(store)
      model = { ...model, privateData: true }
    } else {
      db = new OceanDb(join(dir, 'ocean.sqlite'), sites)
      const tls = localCertificate()
      const token = key()
      const as = await start(createAsServer({ token, tls }))
      calculate = asClient({ url: 'https://' + as + '/as/schedule', token, ca: tls.cert })
    }
    const copilot = await start(createApp({ store, config: { sites }, model, serveUI: false }))
    const app = createOcean({
      db, sites, calculate,
      copilot: copilotClient('http://' + copilot),
      // 仅供演示。移植时由 Ocean 登录态解析用户权限，不接受前端声明身份。
      identify: () => file
        ? { id: 'local-viewer', sites: ['trial'], canSchedule: false }
        : { id: 'demo-planner', sites: ['east', 'west'], canSchedule: true },
    })
    if (!file) for (const site of sites) {
      for (let n = db.catalog(site).runs.length; n < 2; n++) await app.schedule(site)
    }
    const address = await start(app.server, port, host)
    return { url: 'http://' + address, close, db, store }
  } catch (error) {
    await close()
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = trialFile()
  const demo = await startDemo({
    file,
    dir: process.env.OCEAN_DEMO_DIR || 'data/ocean-demo',
    port: Number(process.env.OCEAN_PORT || 3090),
    keep: Number(process.env.APS_KEEP || 5),
    host: process.env.OCEAN_DEMO_HOST || '127.0.0.1',
  })
  console.log((file ? 'Ocean 本机历史试排 · 只读 · ' : 'Ocean 模拟环境 · ') + demo.url + '/ocean/')
  console.log('DeepSeek V4.1 Flash · 问题和历史查询结构会发往官方接口，请勿输入敏感信息。')
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => demo.close())
}
