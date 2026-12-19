import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { check, identifier, normalizePlan, wallTime } from './schedule.js'

const sources = new Map([
  ['trial', '历史试排'], ['published', '已发布计划'], ['demo', '演示数据'],
])
const maxHotBytes = 128 * 1024 ** 2
const idlePlans = 8
const fingerprint = (asOf, source, data) =>
  createHash('sha256').update(asOf).update(source).update(data).digest('hex')

/** 仅供已鉴权的 Ocean 后端按需提供历史结果。不把旧批次挤回近期缓存。 */
export function historySnapshot({ siteId, runId, previousRunId, current, prior }) {
  function fromRun(run, id) {
    check(run && run.siteId === siteId && run.runId === id && sources.has(run.source),
      '历史数据与请求的厂区、批次或来源不匹配。')
    wallTime(run.asOf, 'asOf')
    const plan = normalizePlan(run.schedule)
    const digest = fingerprint(run.asOf, run.source, JSON.stringify(plan))
    return { meta: { id, asOf: run.asOf, source: sources.get(run.source) }, plan, digest }
  }
  const snapshot = fromRun(current, runId)
  if (previousRunId !== null) {
    identifier(previousRunId, 'previousRunId')
    const before = fromRun(prior, previousRunId)
    check(previousRunId !== runId && before.meta.asOf <= snapshot.meta.asOf, '历史批次顺序有误。')
    snapshot.previous = () => before
  } else {
    check(!prior, '未指定上一批次。')
  }
  return snapshot
}

/** 以厂区和批次为复合主键。入库与淘汰在同一事务中完成。 */
export class ScheduleStore {
  #db
  #hot = new Map()
  #hotBytes = 0
  #current
  #prior
  #read
  constructor(path, keep = 5) {
    check(Number.isInteger(keep) && keep >= 1 && keep <= 100, 'APS_KEEP 需要 1–100 的整数')
    this.keep = keep
    this.#db = new DatabaseSync(path)
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        site TEXT NOT NULL, id TEXT NOT NULL, as_of TEXT NOT NULL,
        digest TEXT NOT NULL, meta TEXT NOT NULL, plan TEXT NOT NULL,
        PRIMARY KEY(site, id)
      );
      CREATE INDEX IF NOT EXISTS recent_runs ON runs(site, as_of DESC, id DESC);
    `)
    // 下调保留数后，重启即按各厂区清理。
    this.#db.prepare(`DELETE FROM runs WHERE rowid IN (
      SELECT rowid FROM (SELECT rowid, row_number() OVER
        (PARTITION BY site ORDER BY as_of DESC, id DESC) AS n FROM runs) WHERE n > ?
    )`).run(keep)
    // 先取索引和小字段。只在实际需要数据时将 JSON 从 SQLite 搬到 JS。
    this.#current = this.#db.prepare('SELECT id, digest, meta FROM runs WHERE site=? AND id=?')
    this.#prior = this.#db.prepare(`SELECT id, digest, meta FROM runs WHERE site=?
      AND (as_of, id) < (?, ?) ORDER BY as_of DESC, id DESC LIMIT 1`)
    this.#read = this.#db.prepare('SELECT plan FROM runs WHERE site=? AND id=? AND digest=?')
  }

  put({ siteId, runId, asOf, source, schedule }) {
    identifier(siteId, 'siteId')
    identifier(runId, 'runId')
    wallTime(asOf, 'asOf')
    check(sources.has(source), '需要明确 source 为 trial、published 或 demo')
    const plan = normalizePlan(schedule)
    const meta = { id: runId, asOf, source: sources.get(source), ...plan.stats }
    const data = JSON.stringify(plan)
    const digest = fingerprint(asOf, source, data)
    const db = this.#db
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = db.prepare('SELECT digest FROM runs WHERE site=? AND id=?').get(siteId, runId)
      if (existing) {
        check(existing.digest === digest, '该批次已有不同内容，请使用新的 runId。', 409)
      } else {
        db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)')
          .run(siteId, runId, asOf, digest, JSON.stringify(meta), data)
        db.prepare(`DELETE FROM runs WHERE site=? AND id IN
          (SELECT id FROM runs WHERE site=? ORDER BY as_of DESC, id DESC LIMIT -1 OFFSET ?)`)
          .run(siteId, siteId, this.keep)
        check(db.prepare('SELECT 1 FROM runs WHERE site=? AND id=?').get(siteId, runId),
          '该批次时间早于本厂区保留范围。', 409)
      }
      db.exec('COMMIT')
      return { created: !existing, siteId, run: meta }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  list(site) {
    return this.#db.prepare('SELECT meta FROM runs WHERE site=? ORDER BY as_of DESC, id DESC')
      .all(site).map(row => JSON.parse(row.meta))
  }

  #drop(key) {
    const entry = this.#hot.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    this.#hotBytes -= entry.bytes
    this.#hot.delete(key)
  }

  // 按序列化字节数计费，实际 JS 堆占用另计。活跃问答共享同一只读快照。
  #trim(incoming = 0) {
    for (const [key, entry] of this.#hot) {
      if (this.#hotBytes + incoming <= maxHotBytes && this.#hot.size <= idlePlans) break
      if (!entry.users) this.#drop(key)
    }
  }

  #readPlan(site, { id, digest }) {
    const data = this.#read.get(site, id, digest)
    check(data, '批次已被淘汰，请从历史表读取。', 404)
    return data.plan
  }

  #reuse(site, row, pin) {
    const key = JSON.stringify([site, row.id, row.digest])
    let entry = this.#hot.get(key)
    if (entry) {
      clearTimeout(entry.timer)
      this.#hot.delete(key)
    } else {
      const data = this.#readPlan(site, row)
      const bytes = Buffer.byteLength(data)
      this.#trim(bytes)
      check(this.#hotBytes + bytes <= maxHotBytes, '同时查询的大批次过多，请稍后重试。', 429)
      entry = { plan: JSON.parse(data), bytes, users: 0 }
      this.#hotBytes += bytes
    }
    this.#hot.set(key, entry)
    entry.users++
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--entry.users || this.#hot.get(key) !== entry) return
      entry.timer = setTimeout(() => this.#drop(key), 120000).unref()
      this.#trim()
    }
    if (!pin) release()
    return { plan: entry.plan, release: pin ? release : undefined }
  }

  // 普通调用固定两批快照。HTTP 按需读取上一批，用摘要防止并发淘汰后错配。
  select(site, id, previousRunId, { deferPrevious = false, pin = false } = {}) {
    const row = this.#current.get(site, id)
    check(row, '找不到所选批次，可能已被更新淘汰，请刷新页面。', 404)
    const meta = JSON.parse(row.meta)
    const previous = this.#prior.get(site, meta.asOf, id)
    check(previousRunId === undefined || (previous?.id ?? null) === previousRunId,
      '相邻批次不在缓存中，请从历史表读取。', 404)
    const current = deferPrevious ? this.#reuse(site, row, pin) : { plan: JSON.parse(this.#readPlan(site, row)) }
    const pinned = previous && !deferPrevious ? JSON.parse(this.#readPlan(site, previous)) : undefined
    return { meta, digest: row.digest, ...current, previous: previous && (() => ({
      meta: JSON.parse(previous.meta), plan: pinned ?? JSON.parse(this.#readPlan(site, previous)),
    })) }
  }

  close() {
    for (const key of this.#hot.keys()) this.#drop(key)
    this.#db.close()
  }
}
