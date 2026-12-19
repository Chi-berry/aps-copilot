/** Ocean 后端到独立 AS 与 Copilot 服务的两个客户端。浏览器只访问 Ocean。 */
import { request } from 'node:https'
import { check, RequestError } from '../src/schedule.js'

export function asClient({ url, token, ca }) {
  const endpoint = new URL(url)
  check(endpoint.protocol === 'https:', 'AS 接口必须为 HTTPS。')
  return payload => new Promise((resolve, reject) => {
    const fail = () => reject(new RequestError('AS 计算请求失败，原有批次未变更。', 502))
    const req = request(endpoint, {
      method: 'POST', ca, signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    }, res => {
      if (res.statusCode !== 200) {
        res.resume()
        return fail()
      }
      const chunks = []
      let size = 0
      res.on('error', fail)
      res.on('data', data => {
        size += data.length
        if (size > 32 * 1024 ** 2) {
          res.destroy()
          return fail()
        }
        chunks.push(data)
      })
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).schedule) }
        catch { fail() }
      })
    })
    req.on('error', fail)
    req.end(JSON.stringify(payload))
  })
}

/** 这里的 site 必须来自服务端授权结果。禁止透传客户端提供的令牌和地址。 */
export function copilotClient(baseUrl) {
  async function post(path, token, body, timeout) {
    check(token, '缺少服务端访问授权。', 503)
    try {
      const res = await fetch(new URL(path, baseUrl), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body),
      })
      const data = await res.json()
      if (!res.ok) throw new RequestError(data.error || '排产助手暂时不可用。', res.status)
      return data
    } catch (err) {
      if (err instanceof RequestError) throw err
      throw new RequestError('排产助手暂时不可用，仍可查看 Ocean 明细。', 503)
    }
  }
  return {
    async publish(site, run) {
      const result = await post('/api/runs', site.pushToken, run, 2500)
      check(result.siteId === site.id && result.run?.id === run.runId, '同步批次不一致。', 502)
    },
    async ask(site, runId, question, db, taskId, conversationId, selectionId) {
      const siteId = site.id
      const previousRunId = db.previousId(siteId, runId)
      const query = { siteId, runId, previousRunId, question, taskId, conversationId, selectionId }
      let result
      try {
        result = await post('/api/ask', site.readToken, query, 18000)
      } catch (error) {
        if (error.status !== 404 || !site.historyToken) throw error
        // 从 Ocean 读取指定的连续两批，不能用另一条“最新”结果替代。
        result = await post('/api/ask-history', site.historyToken, {
          ...query, current: db.read(siteId, runId),
          prior: previousRunId && db.read(siteId, previousRunId),
        }, 30000)
      }
      check(result.source?.runId === runId && result.source?.siteName === site.name, '助手返回了不同的查询范围。', 502)
      const { answer, columns, rows, followups } = result
      const { siteName, asOf, source } = result.source
      return { answer, columns, rows, followups, source: { siteName, runId, asOf, source } }
    },
  }
}
