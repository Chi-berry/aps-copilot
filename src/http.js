import { jsonBody, reply } from './wire.js'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { authorizedSites } from './config.js'
import { Conversations } from './chat.js'
import { RequestError, check, identifier, label } from './schedule.js'
import { historySnapshot } from './store.js'

function loadDebugUI() {
  const files = new Map()
  for (const [file, type] of Object.entries({
    'index.html': 'text/html', 'app.js': 'text/javascript', 'style.css': 'text/css', 'mark.svg': 'image/svg+xml',
  })) {
    files.set('/' + file, { type, data: readFileSync(new URL('../public/' + file, import.meta.url)) })
  }
  files.set('/', files.get('/index.html'))
  return files
}

export function createApp({ store, config, model, maxUpload = 32 * 1024 * 1024,
  maxPending = 40, maxPerSite = 5, serveUI = false }) {
  check(model?.provider === 'deepseek' && model.key, '请配置 DeepSeek 在线模型。', 503)
  for (const [name, n] of [['APS_CONCURRENCY', maxPending], ['APS_SITE_CONCURRENCY', maxPerSite]]) {
    check(Number.isInteger(n) && n >= 1 && n <= 128, name + ' 应为 1–128 的整数')
  }
  const conversations = new Conversations()
  const active = new Map()
  const files = serveUI && loadDebugUI()
  // 首次提问再加载插件。并发首次请求共享同一次初始化。
  let runtime
  function getRuntime() {
    return runtime ??= import('./agent.js').then(m => m.createScheduleAgent()).catch(error => {
      runtime = undefined
      throw error
    })
  }
  let pending = 0
  let reading = 0
  let largeRequest = false
  const server = createServer({ requestTimeout: 60000, headersTimeout: 15000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      const path = req.url.split('?')[0]
      if (serveUI && req.method === 'GET' && files.has(path)) {
        const file = files.get(path)
        res.writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' })
        return res.end(file.data)
      }
      if (req.method === 'GET' && path === '/healthz') return reply(res, { ok: true })
      const route = req.method + ' ' + path
      const push = route === 'POST /api/runs'
      const history = route === 'POST /api/ask-history'
      check(push || history || route === 'GET /api/catalog' || route === 'POST /api/ask', '接口不存在。', 404)
      const sites = authorizedSites(config, req.headers.authorization, push, history)
      if (route === 'GET /api/catalog') {
        return reply(res, {
          mode: 'model',
          sites: sites.map(({ id, name }) => ({ id, name, runs: store.list(id) })),
        })
      }
      const large = push || history
      check(large ? !largeRequest : reading < maxPending, '请求繁忙，请稍后重试。', 429)
      if (large) largeRequest = true
      else reading++
      let readingBody = !large
      let admitted, snapshot
      try {
        const body = await jsonBody(req, history ? 2 * maxUpload : push ? maxUpload : 8192)
        if (readingBody) {
          reading--
          readingBody = false
        }
        const site = sites.find(s => s.id === body.siteId)
        check(site, '无权访问该厂区。', 403)
        if (push) {
          const result = store.put(body)
          return reply(res, result, result.created ? 201 : 200)
        }
        const { question, runId, conversationId } = body
        identifier(runId, 'runId')
        if (conversationId !== undefined) identifier(conversationId, 'conversationId')
        check(typeof question === 'string' && question.trim().length && question.length <= 500,
          '请提供 1–500 个字符的排产问题。')
        const count = active.get(site.id) || 0
        check(count < maxPerSite, '该厂区提问人数已达上限，请稍后重试。', 429)
        check(pending < maxPending, '问答服务繁忙，请稍后重试。', 429)
        active.set(site.id, count + 1)
        pending++
        admitted = site.id
        snapshot = history ? historySnapshot(body) :
          store.select(site.id, runId, body.previousRunId, { deferPrevious: true, pin: true })
        if (history) body.current = body.prior = undefined
        check(body.taskId === undefined || body.selectionId === undefined, '不能同时指定 taskId 和 selectionId。')
        if (body.taskId !== undefined || body.selectionId !== undefined) {
          const field = body.taskId !== undefined ? 'taskId' : 'selectionId'
          const taskId = label(body[field], field)
          const task = snapshot.plan.tasks.find(t => t.id === taskId)
          check(task, '所选任务不属于当前批次，请刷新明细后重选。', 422)
          if (field === 'taskId') snapshot.selected = task
          else snapshot.selection = task
        }
        const key = conversationId && JSON.stringify([site.id, runId, snapshot.digest, conversationId])
        const result = await conversations.ask(await getRuntime(), { key, snapshot, question, model })
        const { asOf, source } = snapshot.meta
        return reply(res, { ...result, source: { siteName: site.name, runId, asOf, source } })
      } finally {
        snapshot?.release?.()
        if (admitted) {
          pending--
          active.set(admitted, active.get(admitted) - 1)
        }
        if (readingBody) reading--
        if (large) largeRequest = false
      }
    } catch (error) {
      if (!req.complete) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      if (error instanceof RequestError) return reply(res, { error: error.message }, error.status)
      // 避免在日志中记录业务数据、问题或上游响应。
      console.error('Request failed', error?.code || error?.name)
      return reply(res, { error: '服务处理失败，请稍后重试。' }, 500)
    }
  })
  server.once('close', () => {
    conversations.clear()
    runtime?.then(agent => agent.close()).catch(() => console.error('dsh 关闭失败'))
    runtime = undefined
  })
  return server
}
