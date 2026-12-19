// npm run memory -- --live --sites，首问和追问都真实调用 DeepSeek。
export const siteCount = 8
const perSite = 5
export const users = siteCount * perSite

function counts(results) {
  const success = results.filter(r => r.ok).length
  const statuses = {}
  for (const { status } of results) statuses[status] = (statuses[status] || 0) + 1
  return { requests: results.length, success, failed: results.length - success, rateLimited: statuses[429] || 0, statuses }
}

export async function runSites({ sites, synthetic, push, post, sample, token }) {
  const report = { sites: sites.length, perSite, users, runsPerSite: 2, idle: await sample() }
  const clients = []
  for (const [i, site] of sites.entries()) {
    const schedule = synthetic('AX' + (i + 1))
    report.tasksPerRun = schedule.tasks.length
    report.bytesPerRun = Buffer.byteLength(JSON.stringify(schedule))
    const { prior, current } = await push(site, schedule)
    for (let j = 0; j < perSite; j++) {
      const stages = schedule.tasks.slice(4 * j, 4 * j + 4)
      const part = stages[0].part_code
      const query = { siteId: site.id, runId: current.runId, previousRunId: prior.runId, conversationId: token() }
      clients.push({ site, stages, query, first: '请列出零件 ' + part + ' 的全部工序排产明细。' })
    }
  }
  report.loaded = await sample()
  const all = []
  async function wave(followup) {
    const start = performance.now()
    const results = await Promise.all(clients.map(async ({ site, stages, query, first }) => {
      const sent = performance.now()
      const result = { site: site.id, ok: false }
      try {
        const question = followup ? '请重新查询刚才那个零件的所有工序和设备明细。' : first
        const { source, rows } = await post('/api/ask', site.readToken, { ...query, question })
        result.status = 200
        result.ok = source?.siteName === site.name && source.runId === query.runId &&
          rows?.length === stages.length && rows.every(([part, number, code], i) =>
            part === stages[i].part_code && Number(number) === stages[i].stage_order && code === stages[i].code)
      } catch (error) {
        result.status = error.status || 'clientError'
      }
      result.ms = Math.round(performance.now() - sent)
      return result
    }))
    const elapsedMs = Math.round(performance.now() - start)
    all.push(...results)
    const times = results.map(r => r.ms).sort((a, b) => a - b)
    const percentile = p => times[Math.ceil(p * times.length) - 1]
    return { ...counts(results), elapsedMs, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
      maxMs: times.at(-1), memory: await sample() }
  }
  const start = performance.now()
  report.first = await wave(false)
  report.followup = await wave(true)
  report.elapsedMs = Math.round(performance.now() - start)
  report.peakRss = report.followup.memory.peakRss
  report.model = report.followup.memory.model
  report.total = counts(all)
  report.bySite = Object.fromEntries(sites.map(({ id }) => [id, counts(all.filter(r => r.site === id))]))
  report.passed = report.total.failed === 0 && report.model.calls === 2 * users
  return report
}
