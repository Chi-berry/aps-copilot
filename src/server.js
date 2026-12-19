import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, loadModel } from './config.js'
import { createApp } from './http.js'
import { check } from './schedule.js'
import { ScheduleStore } from './store.js'

function demoSetup(store) {
  const sample = JSON.parse(readFileSync(new URL('../examples/schedule.json', import.meta.url)))
  const sites = [{ id: 'east', name: '东区 · 演示' }, { id: 'west', name: '西区 · 演示' }]
  const add = (siteId, runId, asOf) => store.put({ siteId, runId, asOf, source: 'demo', schedule: sample })
  add('east', 'DEMO-02', '2026-12-18 08:00:00')
  sample.tasks[2].end_ms += 7200000
  add('east', 'DEMO-01', '2026-12-17 20:00:00')
  sample.tasks = sample.tasks.slice(-2).map(t => ({ ...t, group: 0, part_code: 'ZX-302' }))
  sample.groups = [{ business_id: 'SO-3001', due_ms: 36000000 }]
  add('west', 'WEST-01', '2026-12-18 08:00:00')
  return { demo: true, sites }
}

const demo = process.argv.includes('--demo')
const host = demo ? '127.0.0.1' : process.env.APS_HOST || '127.0.0.1'
const port = Number(process.env.PORT || 3088)
const dir = process.env.APS_DATA_DIR || 'data'
const maxUpload = Number(process.env.APS_MAX_MB || 32) * 1024 ** 2
const maxPending = Number(process.env.APS_CONCURRENCY || 40)
const maxPerSite = Number(process.env.APS_SITE_CONCURRENCY || 5)
check(Number.isInteger(port) && port > 0 && port <= 65535, 'PORT 无效')
check(Number.isSafeInteger(maxUpload) && maxUpload > 0 && maxUpload <= 256 * 1024 ** 2, 'APS_MAX_MB 应大于 0 且不超过 256')
const model = loadModel(process.env)
const production = demo ? undefined : loadConfig()
if (!demo) mkdirSync(dir, { recursive: true, mode: 0o700 })
const store = demo ? new ScheduleStore(':memory:') :
  new ScheduleStore(join(dir, 'cache.sqlite'), Number(process.env.APS_KEEP || 5))
const config = production || demoSetup(store)
const server = createApp({ store, config, model, maxUpload, maxPending, maxPerSite,
  serveUI: demo || process.env.APS_STANDALONE_UI === '1' })
server.listen(port, host, () => console.log('APS-Copilot ' + (demo ? '演示 ' : '') + 'http://' + host + ':' + port))
function shutdown() {
  server.close(() => store.close())
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
