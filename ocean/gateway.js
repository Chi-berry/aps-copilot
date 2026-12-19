import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { check, identifier, label, RequestError } from '../src/schedule.js'
import { jsonBody, reply } from '../src/wire.js'

const assets = new Map()
for (const [file, mime] of Object.entries({
  'index.html': 'text/html', 'ocean.js': 'text/javascript', 'ocean.css': 'text/css',
  'copilot.js': 'text/javascript', 'copilot.css': 'text/css', 'pet.svg': 'image/svg+xml',
})) {
  assets.set('/ocean/' + file, { mime, data: readFileSync(new URL('./web/' + file, import.meta.url)) })
}
for (const path of ['/', '/ocean', '/ocean/']) assets.set(path, assets.get('/ocean/index.html'))

// 身份只来自 Ocean 已验证的会话。旧页面或无稳定用户 ID 的接入保持单轮查询。
function conversationFor(user, siteId, runId, id) {
  const hasUserId = typeof user.id === 'string' ? Boolean(user.id.trim()) : Number.isSafeInteger(user.id)
  if (id === undefined || !hasUserId) return
  check(typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
    '对话标识无效，请刷新后重试。')
  return createHash('sha256').update(JSON.stringify([user.id, siteId, runId, id])).digest('hex')
}

/** 模拟 Ocean K8s 业务服务。AS 只接收业务服务从数据库取出的工单。 */
export function createOcean({ db, sites, identify, calculate, copilot }) {
  const busy = new Set()
  async function schedule(site) {
    check(calculate, '本机历史试排只支持查询。', 403)
    check(!busy.has(site.id), '本厂区正在排产，请稍后刷新。', 409)
    busy.add(site.id)
    try {
      const request = db.nextRequest(site.id)
      const result = await calculate(request)
      const run = db.commit(request, result)
      try {
        await copilot.publish(site, run)
        return { runId: run.runId, synced: true }
      } catch {
        // Ocean 已经提交。同步失败不会回滚业务结果，后续查询可按批次从历史表读取。
        return { runId: run.runId, synced: false }
      }
    } finally {
      busy.delete(site.id)
    }
  }

  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname
      if (!calculate) {
        check(/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '') &&
          !['same-site', 'cross-site'].includes(req.headers['sec-fetch-site']),
          '请从本机访问试排页面。', 403)
      }
      check(!['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']) || req.method === 'GET',
        '请在 Ocean 页面内操作。', 403)
      if (req.method === 'GET' && assets.has(path)) {
        const { mime, data } = assets.get(path)
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' })
        return res.end(data)
      }
      if (req.method === 'GET' && path === '/healthz') return reply(res, { ok: true })
      const route = req.method + ' ' + path
      check(['GET /ocean/api/catalog', 'GET /ocean/api/detail', 'POST /ocean/api/ask',
        'POST /ocean/api/schedule'].includes(route), '接口不存在。', 404)
      const user = await identify(req)
      check(user, '请先登录 Ocean。', 401)
      const permitted = sites.filter(site => user.sites.includes(site.id))
      if (route === 'GET /ocean/api/catalog')
        return reply(res, { sites: permitted.map(site => db.catalog(site)), modelEnabled: true,
          readOnly: user.canSchedule !== true || !calculate })
      const input = req.method === 'POST' ? await jsonBody(req, 8192) : Object.fromEntries(url.searchParams)
      const site = permitted.find(s => s.id === input.siteId)
      check(site, '无权访问该厂区。', 403)
      if (route === 'POST /ocean/api/schedule') {
        check(user.canSchedule === true, '当前用户无排产权限。', 403)
        return reply(res, await schedule(site))
      }
      const runId = identifier(input.runId, 'runId')
      if (route === 'GET /ocean/api/detail') return reply(res, db.detail(site.id, runId))
      const question = input.question
      check(typeof question === 'string' && question.trim() && question.length <= 500, '请输入 1–500 字的问题。')
      const conversationId = conversationFor(user, site.id, runId, input.conversationId)
      const selectionId = input.selectionId === undefined ? undefined : label(input.selectionId, 'selectionId')
      return reply(res, await copilot.ask(site, runId, question, db, input.taskId, conversationId, selectionId))
    } catch (err) {
      if (!req.complete) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      if (err instanceof RequestError) return reply(res, { error: err.message }, err.status)
      console.error('Ocean request failed', err?.code || err?.name)
      reply(res, { error: 'Ocean 服务暂时不可用。' }, 500)
    }
  })
  return { server, schedule }
}
