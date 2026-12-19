import { mountCopilot } from './copilot.js'

const el = id => document.getElementById(id)
const format = n => n.toLocaleString('zh-CN')
const sourceName = source => ({ trial: '历史试排', published: '已发布计划', demo: '演示数据' })[source] || source
const siteSelect = el('site')
const runSelect = el('run')
const pageNumber = el('page-number')
const sortButtons = document.querySelectorAll('[data-sort]')

async function api(path, options) {
  const response = await fetch('/ocean/api/' + path, { credentials: 'same-origin', ...options })
  const result = await response.json()
  if (!response.ok || result.error) throw new Error(result.error || '请求失败，请刷新后重试。')
  return result
}

function post(path, body, signal) {
  return api(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
}

const bot = mountCopilot({
  target: document.body,
  ask: (body, signal) => post('ask', body, signal),
})

let catalog, site, run, detail, selected, request
let showingHistory = false
let scheduling = false
let filtered = []
let page = 1
let sortKey = ''
let ascending = true
let searchTimer

function message(text, error = false) {
  el('message').hidden = !text
  el('message').textContent = text
  el('message').classList.toggle('error', error)
}

function cell(tr, text, className = '') {
  const td = tr.insertCell()
  td.textContent = text
  td.className = className
  return td
}

function action(tr, label, icon = false) {
  const button = document.createElement('button')
  button.className = 'link'
  if (icon) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const use = document.createElementNS(svg.namespaceURI, 'use')
    use.setAttribute('href', '#assistant-icon')
    svg.append(use)
    button.append(svg)
  }
  button.append(label)
  cell(tr, '', 'last').append(button)
  return button
}

function selectRow(row) {
  selected = row
  for (const tr of el('rows').rows) tr.classList.toggle('chosen', tr.dataset.task === row?.taskId && !!row)
  el('selection').textContent = row
    ? '已选 ' + row.partCode + ' · ' + row.process + ' · ' + row.machineName
    : '选中任务后，可向右下角的助手提问。'
  bot.setContext(detail && !showingHistory ? {
    siteId: site.id, siteName: site.name, runId: run.id, asOf: run.asOf, source: sourceName(run.source),
    readOnly: catalog.readOnly === true,
    canCompare: site.runs.length > 1 && run.id !== site.runs.at(-1).id,
    taskId: row?.taskId, partCode: row?.partCode, machineName: row?.machineName, orderId: row?.orderId,
    stage: row?.stage, process: row?.process,
  } : {})
}

function showPage(number) {
  const size = Number(el('size').value)
  const pages = Math.max(1, Math.ceil(filtered.length / size))
  page = Math.max(1, Math.min(Math.trunc(number) || 1, pages))
  const offset = (page - 1) * size
  const rows = filtered.slice(offset, offset + size)
  const tbody = el('rows')
  tbody.replaceChildren()
  if (!rows.length) cell(tbody.insertRow(), '没有匹配的任务，请修改筛选条件。', 'empty').colSpan = 10
  rows.forEach((row, index) => {
    const tr = tbody.insertRow()
    tr.dataset.task = row.taskId
    cell(tr, offset + index + 1)
    for (const text of [row.partCode, row.orderId, row.stage + ' · ' + row.process, row.machineName]) {
      cell(tr, text, 'identifier').title = text
    }
    for (const time of [row.start, row.end, row.due]) {
      cell(tr, time.endsWith(':00') && time.length === 19 ? time.slice(0, 16) : time).title = time
    }
    const status = document.createElement('span')
    status.className = row.late ? 'state late' : 'state'
    status.textContent = row.late ? '预计延期' : '预计按期'
    cell(tr, '').append(status)
    const button = action(tr, '问助手', true)
    button.setAttribute('aria-label', '询问助手关于 ' + row.partCode + ' 的 ' + row.process + ' 工序')
    tr.onclick = event => {
      const open = button.contains(event.target)
      selectRow(!open && selected === row ? null : row)
      if (open) bot.open()
    }
  })
  el('grid').scrollTop = 0
  el('count').textContent = '共 ' + format(filtered.length) + ' 条'
  pageNumber.hidden = pages <= 10
  pageNumber.max = pages
  pageNumber.value = page
  el('page').textContent = (pageNumber.hidden ? page : '') + ' / ' + pages
  el('prev').disabled = page <= 1
  el('next').disabled = page >= pages
  selectRow(rows.includes(selected) ? selected : null)
}

function filterRows() {
  clearTimeout(searchTimer)
  if (!detail) return
  const query = el('keyword').value.trim().toUpperCase()
  const status = el('status').value
  // 无筛选和排序时直接分页，不复制整批明细。排序只作用于筛选后的数组。
  filtered = !query && !status && !sortKey ? detail.rows : detail.rows.filter(row => {
    if (status && row.late !== (status === 'late')) return false
    return !query || [row.partCode, row.machineName, row.orderId].some(v => v.toUpperCase().includes(query))
  })
  if (sortKey) {
    filtered.sort((a, b) => (ascending ? 1 : -1) * a[sortKey].localeCompare(b[sortKey]))
  }
  for (const button of sortButtons) {
    const th = button.parentElement
    if (button.dataset.sort === sortKey) th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending')
    else th.removeAttribute('aria-sort')
  }
  el('reset').disabled = !el('keyword').value && !status && !sortKey
  showPage(1)
}

function resetFilters() {
  el('keyword').value = ''
  el('status').value = ''
  sortKey = ''
  filterRows()
}

function renderResults() {
  const { groupCount, lateGroups } = detail
  const onTime = groupCount - lateGroups
  el('parts').textContent = format(run.partCount)
  el('machines').textContent = format(run.machineCount)
  el('tasks').textContent = format(run.taskCount)
  el('late').textContent = format(lateGroups)
  el('risk').classList.toggle('warning', lateGroups > 0)
  el('rate').value = groupCount ? onTime / groupCount : 0
  el('ratio').textContent = groupCount ? (100 * onTime / groupCount).toFixed(1) + '%' : '—'
  el('groups').textContent = '按期 ' + format(onTime) + ' / 共 ' + format(groupCount) + ' 组'
  resetFilters()
}

function renderHistory() {
  const tbody = el('batches')
  tbody.replaceChildren()
  for (const batch of site.runs) {
    const tr = tbody.insertRow()
    const id = cell(tr, batch.id, 'identifier')
    if (!catalog.readOnly && batch.id === site.latestRunId) {
      const tag = document.createElement('span')
      tag.className = 'tag'
      tag.textContent = '最新'
      id.append(tag)
    }
    cell(tr, batch.asOf)
    cell(tr, sourceName(batch.source))
    for (const count of [batch.taskCount, batch.partCount, batch.machineCount]) cell(tr, format(count))
    action(tr, '查看明细')
    tr.onclick = () => {
      showingHistory = false
      loadRun(batch.id)
    }
  }
}

function layout() {
  const isLatest = run && run.id === site.latestRunId
  const readOnly = catalog?.readOnly === true
  const timeLabel = readOnly ? '排程基准时间' : '排产时间'
  el('time-column').textContent = timeLabel
  el('environment').hidden = !catalog
  el('environment').textContent = !catalog ? '' : readOnly ? '历史试排 · 只读' : '模拟环境'
  el('environment').classList.toggle('read-only', readOnly)
  el('title').textContent = showingHistory ? '批次记录' : '排产结果'
  document.title = el('title').textContent + (readOnly ? ' · 历史试排（只读）' : '') + ' · OCEAN 生产计划'
  const current = showingHistory ? 'history' : 'results'
  for (const id of ['results', 'history']) {
    if (id === current) el(id).setAttribute('aria-current', 'page')
    else el(id).removeAttribute('aria-current')
  }
  el('badge').hidden = readOnly || showingHistory || !run
  el('badge').classList.toggle('old', !isLatest)
  el('badge').textContent = isLatest ? '最新批次' : '历史批次'
  el('subtitle').textContent = showingHistory && site
    ? site.name + ' · 共 ' + site.runs.length + ' 个批次' + (readOnly ? '' : '，按排产时间倒序排列')
    : run ? timeLabel + ' ' + run.asOf + ' · ' + sourceName(run.source) : '暂无批次'
  el('run-picker').hidden = showingHistory
  el('overview').hidden = el('details').hidden = el('footnote').hidden = showingHistory || !detail
  el('records').hidden = !showingHistory || !site?.runs.length
  el('records').inert = scheduling
  siteSelect.disabled = scheduling || !catalog?.sites.length
  runSelect.disabled = scheduling || !site?.runs.length
  el('refresh').disabled = scheduling
  el('schedule').hidden = !catalog || readOnly
  el('schedule').disabled = scheduling || !site || readOnly
  el('history').disabled = el('results').disabled = scheduling
}

// The assistant clears its own pending response as soon as the scope changes.
function beginLoad() {
  clearTimeout(searchTimer)
  request?.abort()
  request = new AbortController()
  detail = null
  selected = null
  filtered = []
  bot.setContext({})
  el('rows').replaceChildren()
  return request.signal
}

async function loadRun(id) {
  const signal = beginLoad()
  run = site.runs.find(item => item.id === id)
  runSelect.value = run?.id || ''
  runSelect.title = run?.id || ''
  layout()
  if (!run) return message(catalog.readOnly ? '此厂区暂无可查看的历史试排。' : '此厂区暂无排产结果，可点击“重新排产”生成模拟批次。')
  const params = new URLSearchParams({ siteId: site.id, runId: run.id })
  message('正在读取排产明细…')
  try {
    const result = await api('detail?' + params, { signal })
    if (signal.aborted) return
    if (result.siteId !== site.id || result.runId !== run.id) throw new Error('批次与所选范围不一致，请刷新。')
    detail = result
    renderResults()
    layout()
    message('')
  } catch (error) {
    if (!signal.aborted) message(error.message, true)
  }
}

function loadSite(id, batch) {
  site = catalog.sites.find(item => item.id === id)
  siteSelect.value = id
  runSelect.replaceChildren(...site.runs.map(item => {
    const prefix = catalog.readOnly ? '' : item.id === site.latestRunId ? '最新 · ' : '历史 · '
    return new Option(prefix + item.id, item.id)
  }))
  renderHistory()
  return loadRun(batch || site.latestRunId || site.runs[0]?.id)
}

async function refresh(siteId, batch) {
  const signal = beginLoad()
  site = run = catalog = null
  el('batches').replaceChildren()
  runSelect.replaceChildren()
  siteSelect.replaceChildren(new Option('选择厂区', ''))
  layout()
  message('正在获取厂区与排产批次…')
  try {
    const result = await api('catalog', { signal })
    if (signal.aborted) return
    if (!result.sites.length) throw new Error('当前账号没有可用厂区。')
    catalog = result
    siteSelect.replaceChildren(...catalog.sites.map(item => new Option(item.name, item.id)))
    const current = catalog.sites.find(item => item.id === siteId) || catalog.sites[0]
    await loadSite(current.id, batch)
  } catch (error) {
    if (!signal.aborted) message(error.message, true)
  }
}

el('schedule').onclick = () => {
  if (!site || catalog.readOnly || scheduling) return
  el('explain').textContent = '将根据' + site.name + '的当前工单生成一个新的模拟批次。原最新批次将转为历史记录。'
  el('confirm').returnValue = ''
  el('confirm').showModal()
}
el('confirm').onclose = async () => {
  if (el('confirm').returnValue !== 'run' || !site || catalog.readOnly || scheduling) return
  scheduling = true
  layout()
  message('正在生成新的排产批次…')
  const siteId = site.id
  try {
    const result = await post('schedule', { siteId })
    showingHistory = false
    await refresh(siteId, result.runId)
    if (detail) message(result.synced ? '已切换至新批次 ' + result.runId + '，助手数据已同步。'
      : '新批次已生成，助手数据暂未同步。请稍后刷新。', !result.synced)
  } catch (error) {
    message(error.message + ' 请先刷新批次记录，再决定是否重试。', true)
  } finally {
    scheduling = false
    layout()
  }
}
el('results').onclick = () => { showingHistory = false; selectRow(selected); layout() }
el('history').onclick = () => { showingHistory = true; bot.setContext(null); layout() }
siteSelect.onchange = () => loadSite(siteSelect.value)
runSelect.onchange = () => loadRun(runSelect.value)
el('refresh').onclick = () => refresh(site?.id)
el('keyword').oninput = () => {
  clearTimeout(searchTimer)
  if (detail?.rows.length > 1000 && el('keyword').value) searchTimer = setTimeout(filterRows, 120)
  else filterRows()
}
el('status').onchange = filterRows
el('reset').onclick = resetFilters
el('size').onchange = () => showPage(1)
pageNumber.onchange = () => showPage(pageNumber.valueAsNumber || page)
pageNumber.onkeydown = event => {
  if (event.key === 'Enter') pageNumber.blur()
}
el('prev').onclick = () => showPage(page - 1)
el('next').onclick = () => showPage(page + 1)
for (const button of sortButtons) {
  button.onclick = () => {
    ascending = sortKey !== button.dataset.sort || !ascending
    sortKey = button.dataset.sort
    filterRows()
  }
}
refresh()
