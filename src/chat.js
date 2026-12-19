import { check } from './schedule.js'
import { plannerFor } from './planner.js'
import { answerFor } from './queries.js'
import { renderExplanation, summarize } from './context.js'

const lifetime = 30 * 60 * 1000
const maxTurns = 10
const maxBytes = 32 * 1024
const clarification = {
  answer: '还不能确定你指的是哪一项。请补充零件号、业务单号、指标名或表中的行号。',
  followups: ['零件记录是什么指标？', '按期交付的是哪一组？', '本次排产概况'],
}

// 只在服务端保存已完成的摘要。每次重新鉴权、重新选取快照。一个会话同时只执行一轮。
export class Conversations {
  #entries = new Map()
  #limit
  #idle
  constructor({ limit = 1024, idle = lifetime } = {}) {
    this.#limit = limit
    this.#idle = idle
  }

  get size() { return this.#entries.size }
  clear() {
    for (const entry of this.#entries.values()) clearTimeout(entry.timer)
    this.#entries.clear()
  }

  #acquire(key) {
    const existing = this.#entries.get(key)
    check(!existing?.busy, '当前对话还有一个问题未完成，请稍后重试。', 409)
    if (existing) {
      this.#entries.delete(key)
      clearTimeout(existing.timer)
    }
    if (this.#entries.size >= this.#limit) {
      const oldest = [...this.#entries].find(([, entry]) => !entry.busy)
      check(oldest, '当前对话过多，请稍后重试。', 429)
      clearTimeout(oldest[1].timer)
      this.#entries.delete(oldest[0])
    }
    const entry = existing || { turns: [] }
    entry.busy = true
    this.#entries.set(key, entry)
    return entry
  }

  // 计时器单独创建，避免闭包持有请求的排产快照。
  #release(key, entry) {
    if (!entry || this.#entries.get(key) !== entry) return
    entry.busy = false
    if (entry.turns.length) entry.timer = setTimeout(() => this.#entries.delete(key), this.#idle).unref()
    else this.#entries.delete(key)
  }

  async ask(runtime, { key, snapshot, question, model, onTrace }) {
    const entry = key ? this.#acquire(key) : undefined
    const history = entry?.turns || []
    let intent, rowRefs, restated, decision
    try {
      const result = await runtime.run({
        question,
        plan: plannerFor(snapshot.plan, model, snapshot.selected, history, snapshot.selection, info => { decision = info }),
        query: action => {
          intent = action
          if (action.kind === 'clarify') return clarification
          if (action.kind === 'restate') {
            const turn = history.at(-Number(action.value))
            const answer = renderExplanation(turn, action.wording)
            if (!answer) return { answer: '模型的解释未通过字段校验，请重新提问或查看原查询结果。' }
            restated = turn
            return { answer }
          }
          let scope = snapshot
          if (action.kind === 'task' && !snapshot.selected) {
            const selected = snapshot.plan.tasks.find(task => task.id === action.value)
            if (!selected) return clarification
            scope = { ...snapshot, selected }
          }
          return answerFor(scope, question, action, refs => { rowRefs = refs })
        },
      })
      onTrace?.({ ...decision, action: intent.kind, generated: Boolean(restated) })
      if (entry) {
        const turn = intent.kind === 'restate' ? restated : summarize(snapshot, intent, result, rowRefs)
        if (turn) {
          history.push(turn)
          while (history.length > maxTurns || Buffer.byteLength(JSON.stringify(history)) > maxBytes) history.shift()
        }
      }
      return result
    } finally {
      this.#release(key, entry)
    }
  }
}
