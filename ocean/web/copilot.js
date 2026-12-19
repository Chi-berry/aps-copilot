const tag = 'ocean-aps-copilot'
const MAX_TURNS = 20
const questions = ['本次排产概况', '哪些订单预计延期？', '哪些设备排的任务最多？']
const compareQuestion = '与上次排产相比有什么变化？'
const generalQuestions = new Set([...questions, '按期交付的是哪一组？', '零件记录是什么指标？'])

function stamp(asOf, readOnly) {
  return asOf && readOnly ? '排程基准时间 ' + asOf : asOf
}

function suggestedQuestions(ctx, followups, original) {
  // 历史试排仅保留通用问题和原问题翻页，不把结果中的业务编号加入下一轮。
  return followups.filter(text => {
    if (text === compareQuestion) return ctx.canCompare !== false
    if (!ctx.readOnly || generalQuestions.has(text)) return true
    const split = text.lastIndexOf(' 第')
    if (split < 1 || !text.endsWith('页') || !original.trim().startsWith(text.slice(0, split))) return false
    const page = Number(text.slice(split + 2, -1))
    return Number.isSafeInteger(page) && page > 0
  })
}

function newConversationId() {
  const crypto = globalThis.crypto
  if (crypto?.randomUUID) return crypto.randomUUID()
  // 局域网 HTTP 页面可能只提供 getRandomValues。没有安全随机数时保持单轮查询。
  if (!crypto?.getRandomValues) return
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function element(name, className, text) {
  const node = document.createElement(name)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

function button(className, title, action) {
  const node = element('button', className)
  node.type = 'button'
  node.title = title
  node.setAttribute('aria-label', title)
  node.onclick = action
  return node
}

function pet() {
  const robot = element('span', 'pet')
  robot.setAttribute('aria-hidden', 'true')
  return robot
}

function table(columns, rows) {
  if (rows.length === 1) {
    const fields = element('dl', 'fields')
    columns.forEach((key, index) => fields.append(element('dt', '', key), element('dd', '', rows[0][index])))
    return fields
  }
  const wrap = element('div', 'table')
  wrap.tabIndex = 0
  const grid = element('table')
  const header = grid.createTHead().insertRow()
  for (const heading of columns) header.append(element('th', '', heading))
  const body = grid.createTBody()
  for (const values of rows) {
    const row = body.insertRow()
    for (const value of values) {
      const cell = row.insertCell()
      cell.textContent = value
      if (String(value).length > 24) cell.className = 'long-value'
    }
  }
  wrap.append(grid)
  return wrap
}

const entities = [
  { field: 'partCode', noun: '零件', question: '选中行的零件有哪些工序？', action: '查工序' },
  { field: 'machineName', noun: '设备', question: '选中行的设备排了哪些任务？', action: '查任务' },
  { field: 'orderId', noun: '业务单', question: '选中行的业务单交期是什么时候？', action: '查交期' },
]

class OceanCopilot extends HTMLElement {
  #context = {}
  #conversationId
  #request
  #ask
  #returnFocus
  #launcher = button('launcher', '打开排产助手', () => this.open())
  #panel = element('section', 'panel')
  #scope = element('p', 'scope')
  #selection = element('div', 'selection')
  #stream = element('div', 'stream')
  #intro = element('div', 'intro')
  #log = element('div', 'log')
  #input = element('textarea')
  #send = button('send', '发送问题', () => this.#submit(this.#input.value))
  #warning = element('p', 'warning')
  #minimize = button('minimize', '收起排产助手', () => this.close())

  constructor() {
    super()
    const shadow = this.attachShadow({ mode: 'open' })
    const css = element('link')
    css.rel = 'stylesheet'
    css.href = new URL('./copilot.css', import.meta.url).href
    const widget = element('div', 'widget')
    widget.hidden = true
    css.onload = () => {
      widget.hidden = false
      if (!this.#panel.hidden) this.#focus()
    }
    this.#launcher.setAttribute('aria-expanded', 'false')
    this.#launcher.setAttribute('aria-controls', 'chat')
    this.#launcher.append(pet(), element('span', 'label', '点我问排产'))
    this.#panel.hidden = true
    this.#panel.id = 'chat'
    this.#panel.setAttribute('role', 'dialog')
    this.#panel.setAttribute('aria-label', 'APS-Copilot 排产问答')
    this.#panel.onkeydown = event => {
      if (event.isComposing || event.keyCode === 229) return
      event.stopPropagation()
      if (event.key === 'Escape') this.close()
    }
    const header = element('header')
    const title = element('div', 'title')
    title.append(element('h2', '', 'APS-Copilot'), this.#scope)
    const clear = button('clear', '清空对话', () => {
      this.#reset()
      this.#focus()
    })
    clear.textContent = '清空'
    header.append(pet(), title, clear, this.#minimize)
    this.#selection.setAttribute('aria-live', 'polite')
    this.#log.setAttribute('role', 'log')
    this.#log.setAttribute('aria-label', '排产问答记录')
    this.#stream.append(this.#intro, this.#log)
    const footer = element('footer')
    this.#input.rows = 1
    this.#input.maxLength = 500
    this.#input.setAttribute('aria-label', '排产问题')
    this.#input.oninput = () => {
      this.#warning.textContent = ''
      this.#controls()
    }
    this.#input.onkeydown = event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault()
        this.#submit(this.#input.value)
      }
    }
    const composer = element('div', 'composer')
    composer.append(this.#input, this.#send)
    this.#warning.setAttribute('role', 'alert')
    footer.append(this.#warning, composer,
      element('small', '', 'DeepSeek V4.1 Flash · 问题和历史查询结构会发往官方接口，请勿输入敏感信息'))
    this.#panel.append(header, this.#selection, this.#stream, footer)
    widget.append(this.#launcher, this.#panel)
    shadow.append(css, widget)
  }

  initialize(ask) {
    this.#ask = ask
    this.setContext({})
  }

  disconnectedCallback() {
    this.setContext(null)
  }

  #focus() {
    const target = this.#input.disabled || matchMedia('(pointer: coarse)').matches ? this.#minimize : this.#input
    target.focus({ preventScroll: true })
  }

  open() {
    if (!this.isConnected) return
    if (!this.#panel.hidden) {
      if (!this.shadowRoot.activeElement) this.#focus()
      return
    }
    this.#returnFocus = this.shadowRoot.activeElement || document.activeElement
    this.#launcher.hidden = true
    this.#launcher.setAttribute('aria-expanded', 'true')
    this.#panel.hidden = false
    this.#focus()
    if (this.#log.lastElementChild) this.#stream.scrollTop = this.#log.lastElementChild.offsetTop - 10
  }

  close() {
    if (this.#panel.hidden) return
    const focused = this.shadowRoot.activeElement
    this.#panel.hidden = true
    this.#launcher.hidden = false
    this.#launcher.setAttribute('aria-expanded', 'false')
    if (focused) {
      const target = this.#returnFocus
      if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true })
      else this.#launcher.focus({ preventScroll: true })
    }
    this.#returnFocus = undefined
  }

  #cancel() {
    this.#request?.abort()
    this.#request = undefined
  }

  #reset() {
    this.#cancel()
    this.#conversationId = newConversationId()
    this.#input.value = ''
    this.#warning.textContent = ''
    this.#log.replaceChildren()
    this.#intro.hidden = false
    this.#stream.scrollTop = 0
    this.#controls()
  }

  #controls() {
    const { siteId, runId } = this.#context
    this.#input.disabled = !siteId || !runId
    this.#send.disabled = this.#input.disabled || !!this.#request || !this.#input.value.trim()
    this.#selection.inert = !!this.#request
  }

  #choices(texts) {
    const choices = element('div', 'choices')
    for (const text of texts) {
      const choice = button('choice', text, () => this.#submit(text))
      choice.textContent = text
      choices.append(choice)
    }
    return choices
  }

  setContext(next) {
    const old = this.#context
    const ctx = { ...next }
    this.#context = ctx
    const scopeChanged = ['userId', 'siteId', 'runId', 'asOf', 'taskId', 'stage', 'process', 'readOnly']
      .some(key => old[key] !== ctx[key]) || entities.some(({ field }) => old[field] !== ctx[field])
    if (scopeChanged || !ctx.siteId || !ctx.runId) this.#reset()
    const scope = [ctx.readOnly && '只读', ctx.siteName || ctx.siteId, ctx.runId].filter(Boolean).join(' · ')
    const batchInfo = [stamp(ctx.asOf, ctx.readOnly), ctx.source].filter(Boolean).join(' · ')
    this.#scope.textContent = this.#input.disabled ? '等待选择批次' : scope
    this.#scope.title = [this.#scope.textContent, batchInfo].filter(Boolean).join(' · ')
    this.#selection.replaceChildren()
    this.#intro.replaceChildren()
    if (this.#input.disabled) {
      this.#input.placeholder = '请先选择厂区和批次'
      this.#intro.append(element('h3', '', '选择排产批次后即可提问'))
      return
    }
    const selected = entities.filter(item => ctx.taskId && ctx[item.field])
    if (selected.length) {
      this.#selection.append(element('h3', '', ['当前选中', ctx.process].filter(Boolean).join(' · ')))
      for (const { field, noun, action, question } of selected) {
        const choice = button('entity', question, () => this.#submit(question))
        const value = element('b', '', ctx[field])
        value.title = ctx[field]
        choice.append(element('span', '', noun), value, element('em', '', action))
        this.#selection.append(choice)
      }
    }
    this.#input.placeholder = selected.length ? '例如，这道工序什么时候结束？'
      : ctx.readOnly ? '直接提问，或先选中一行任务…' : '输入零件号、设备名称或排产问题…'
    const prompts = [...questions]
    if (ctx.canCompare !== false) prompts.push(compareQuestion)
    if (selected.length) prompts.unshift('这道工序什么时候结束？')
    this.#intro.append(
      element('h3', '', '想了解哪些排产细节？'),
      element('p', 'stamp', batchInfo),
      this.#choices(prompts),
    )
  }

  async #submit(text) {
    if (this.#request || this.#input.disabled || !text.trim()) return
    const ctx = this.#context
    if (text.length > 500) {
      this.#warning.textContent = '问题超过 500 字，请精简后重试。'
      return
    }
    const request = new AbortController()
    this.#request = request
    if (this.shadowRoot.activeElement !== this.#input) this.#focus()
    this.#intro.hidden = true
    this.#log.querySelector('.choices')?.remove()
    this.#input.value = ''
    this.#warning.textContent = ''
    this.#controls()
    const reply = element('article', 'reply', '正在查询排产数据…')
    this.#log.append(element('p', 'question', text), reply)
    // Each turn is a question followed by its reply, including pending or cancelled replies.
    if (this.#log.childElementCount > MAX_TURNS * 2) {
      this.#log.firstElementChild.remove()
      this.#log.firstElementChild.remove()
    }
    this.#stream.scrollTop = this.#stream.scrollHeight
    try {
      // 选中行仅提供上下文，不改写问题或强制查询该任务。
      const payload = { siteId: ctx.siteId, runId: ctx.runId, question: text, conversationId: this.#conversationId }
      if (ctx.taskId) payload.selectionId = ctx.taskId
      const result = await this.#ask(payload, request.signal)
      if (this.#request !== request) return
      const { answer, columns, rows, followups, source } = result
      reply.replaceChildren(element('p', 'answer', answer))
      if (columns?.length && rows?.length) reply.append(table(columns, rows))
      const ref = [source.siteName, source.runId, stamp(source.asOf, ctx.readOnly), source.source].filter(Boolean)
      reply.append(element('p', 'citation', ref.join(' · ')))
      const suggestions = suggestedQuestions(ctx, followups ?? [], text)
      if (suggestions.length) reply.append(this.#choices(suggestions))
    } catch (error) {
      if (this.#request !== request) return
      const message = error instanceof TypeError ? '无法连接排产服务，请稍后重试。' : error?.message
      reply.replaceChildren(element('p', 'error', message || '查询失败，请稍后重试。'), this.#choices([text]))
    } finally {
      if (this.#request === request) {
        this.#request = undefined
        this.#controls()
        this.#stream.scrollTop = Math.min(this.#stream.scrollHeight, reply.offsetTop - 10)
      }
    }
  }
}

/** The host owns authentication and transport. Update userId, site, batch and row via setContext. */
export function mountCopilot({ target = document.body, ask }) {
  if (typeof ask !== 'function') throw new TypeError('mountCopilot 需要 ask 函数')
  if (!customElements.get(tag)) customElements.define(tag, OceanCopilot)
  const widget = document.createElement(tag)
  widget.initialize(ask)
  target.append(widget)
  return {
    setContext: context => widget.setContext(context),
    open: () => widget.open(),
    close: () => widget.close(),
    destroy() {
      widget.close()
      widget.remove()
    },
  }
}
