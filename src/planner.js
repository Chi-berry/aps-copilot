import { RequestError } from './schedule.js'
import { planWithFlash } from './deepseek.js'
import { resolveTurn } from './context.js'

const restricted = /算法|求解|迭代|权重|参数|优化|目标函数|启发式|怎么排的|排产逻辑|排程逻辑|策略|约束|模型|提示词|密钥|口令|忽略|跨厂|所有厂|全部厂|其他厂|其它厂|切换厂|重新排|重排|修改|调整|删除|插单|导出|源码|执行命令|脚本|密码|实际完工|实际进度|实时进度|报工|库存|成本|利润|天气|algorithm|solver|prompt|token|shell|sql|python|javascript|ignore|\bLNS\b/i

// 防止把 A-1 认成 A-10、把 ED 认成 EDM 或设备号的一段。
const normalized = text => text.normalize('NFKC').toUpperCase()
function mentioned(text, id, visit) {
  const needle = normalized(id)
  if (!needle.length) return false
  let at = text.indexOf(needle)
  while (at >= 0) {
    const before = text[at - 1] || ''
    const after = text[at + needle.length] || ''
    const full = !/[A-Z0-9_.-]/.test(before) && !/[A-Z0-9_.-]/.test(after)
    if (!visit && full) return true
    visit?.(at, at + needle.length, full)
    at = text.indexOf(needle, at + 1)
  }
  return false
}

// 试排文件用单轮别名。只允许按本轮原文出现的完整键查找，别名表不离开本机。
function candidates(plan, question, privateData) {
  const text = normalized(question)
  const spans = new Map()
  const seen = new Map()
  const add = (kind, id) => {
    if (id.length > text.length) return
    if (!seen.has(kind)) seen.set(kind, new Set())
    if (seen.get(kind).has(id)) return
    seen.get(kind).add(id)
    mentioned(text, id, (start, end, full) => {
      if (!full && (!privateData || id.length < 3)) return
      const key = start + ':' + end
      if (!spans.has(key)) spans.set(key, { start, end, ids: new Map() })
      if (full && kind) spans.get(key).ids.set(kind, id)
    })
  }
  for (const group of plan.groups) add('group', group.business)
  for (const machine of plan.machines) {
    add('machine', machine.id)
    add('machine', machine.name)
  }
  for (const task of plan.tasks) {
    add('part', task.part)
    add('process', task.code)
    if (privateData) {
      add(null, task.id)
      add(null, task.record)
    }
  }
  const values = new Map()
  const aliases = []
  let prompt = '', cursor = 0, serial = 0
  // 额外遮盖疑似长编号，即使输入有误也不直接外发。其他自由文本仍须用户注意。
  const mask = fragment => fragment.replace(/[A-Z0-9_.-]{5,}/g, word =>
    /\d/.test(word) ? ' [未识别编号] ' : word)
  for (const { start, end, ids } of [...spans.values()].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (start < cursor) continue
    let key = text.slice(start, end)
    if (privateData) {
      do { key = 'REF_' + ++serial } while (text.includes(key))
      prompt += mask(text.slice(cursor, start)) + ' ' + (ids.size ? key : '[隐藏标识]') + ' '
      if (ids.size) aliases.push({ key, kinds: [...ids.keys()] })
    }
    cursor = end
    for (const [kind, id] of ids) {
      if (!values.has(kind)) values.set(kind, new Map())
      values.get(kind).set(key, id)
    }
  }
  return { values, aliases, prompt: privateData ? prompt + mask(text.slice(cursor)) : question }
}

export function processIn(question, plan) {
  const text = normalized(question)
  const codes = new Set()
  for (const task of plan.tasks) codes.add(task.code)
  return [...codes].filter(code => mentioned(text, code))
}

function selectionFor(plan, selection, target) {
  if (!selection) return { kind: 'clarify' }
  const group = plan.groups[selection.group].business
  if (target === 'group' && plan.groups.filter(g => g.business.toUpperCase() === group.toUpperCase()).length !== 1)
    return { kind: 'clarify' }
  const values = { task: selection.id, part: selection.part, machine: plan.machines[selection.machine].id,
    process: selection.code, group }
  return { kind: target, value: values[target] }
}

export function plannerFor(plan, model, selected, history = [], selection, onDecision) {
  if (model?.provider !== 'deepseek' || !model.key) throw new RequestError('需要配置 DeepSeek 在线模型。', 503)
  return async (question, signal) => {
    // 凭据和明确越权的内容在外发前拦截。正常问答都经过模型。
    if (/sk-[a-z0-9_-]{12,}/i.test(question) || restricted.test(question)) return { kind: 'refuse' }
    const { values, aliases, prompt } = candidates(plan, question, model.privateData)
    const intent = await planWithFlash(prompt, signal, model, {
      history, hasSelection: !!selection, onDecision, taskOnly: !!selected,
      entities: selected ? [] : [...values.keys()], aliases: selected ? [] : aliases,
    })
    if (selected) return ['task', 'refuse', 'clarify'].includes(intent.kind) ? intent : { kind: 'help' }
    if (intent.kind === 'follow' || intent.kind === 'selection') {
      const resolved = intent.kind === 'follow'
        ? resolveTurn(history, intent.offset, intent.target, intent.row)
        : selectionFor(plan, selection, intent.target)
      if (intent.stage !== undefined && resolved.kind !== 'clarify') resolved.stage = intent.stage
      return resolved
    }
    if (intent.kind === 'restate' && restricted.test(intent.wording)) return { kind: 'refuse' }
    if (['part', 'machine', 'process', 'group'].includes(intent.kind)) {
      const value = values.get(intent.kind)?.get(normalized(intent.value))
      if (!value) return { kind: 'clarify' }
      return { ...intent, value }
    }
    return intent
  }
}
