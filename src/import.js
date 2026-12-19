/** 用文件模拟 APS 生产者。经过与 APS 推送相同的 HTTP 校验和持久化路径。 */
import { readFileSync } from 'node:fs'
import { loadConfig } from './config.js'
import { check } from './schedule.js'

const [file, siteId, runId, source, asOf] = process.argv.slice(2)
check(file && siteId && runId && source, '用法：npm run import -- 文件 厂区ID 批次ID trial|published|demo "YYYY-MM-DD HH:mm:ss"')
const key = process.env.APS_PUSH_TOKEN || loadConfig().sites.find(s => s.id === siteId)?.pushToken
check(key, '请检查厂区 ID 或设置 APS_PUSH_TOKEN')
const schedule = JSON.parse(readFileSync(file, 'utf8'))
const url = new URL('/api/runs', process.env.APS_SERVER || 'http://127.0.0.1:' + (process.env.PORT || 3088))
check(asOf || source !== 'published', '已发布计划必须指定批次时间')
const response = await fetch(url, {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
  headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ siteId, runId, asOf: asOf || schedule.base_time, source, schedule }),
})
if (!response.ok) {
  console.error(response.status, (await response.json()).error)
  process.exitCode = 1
} else {
  const { created, run } = await response.json()
  console.log(created ? '已导入' : '批次已存在', siteId, run.id, run.source, run.taskCount + ' 项任务')
}
