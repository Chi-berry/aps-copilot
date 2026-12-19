/** 在 Copilot 服务所在机器上按厂区验收持久化的批次，口令只在进程内使用。 */
import { loadConfig } from './config.js'
import { check } from './schedule.js'

const [siteId, runId, ...words] = process.argv.slice(2)
const question = words.join(' ').trim()
check(siteId && runId && question, '用法：node src/ask.js 厂区ID 批次ID "排产问题"')
const site = loadConfig().sites.find(s => s.id === siteId)
check(site, '配置中没有该厂区')
const port = Number(process.env.PORT || 3088)
const res = await fetch('http://127.0.0.1:' + port + '/api/ask', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
  headers: { Authorization: 'Bearer ' + site.readToken, 'Content-Type': 'application/json' },
  body: JSON.stringify({ siteId, runId, question }),
})
const result = await res.json()
if (!res.ok) {
  console.error(res.status, result.error)
  process.exitCode = 1
} else {
  check(result.source?.runId === runId && result.source.siteName === site.name, '查询范围不一致')
  console.log(result.source.siteName, result.source.runId, result.source.asOf, result.source.source)
  console.log(result.answer)
  if (result.rows) {
    console.log(result.columns.join('\t'))
    for (const row of result.rows) console.log(row.join('\t'))
  }
}
