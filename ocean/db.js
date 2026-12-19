import { DatabaseSync } from 'node:sqlite'
import { check, normalizePlan, stamp, wallTime } from '../src/schedule.js'
import { demoInput } from './as.js'

/** Ocean 的业务数据库。两个结果表共享同一份不可变快照，通过厂区和批次关联。 */
export class OceanDb {
  #db
  constructor(path, sites) {
    const db = this.#db = new DatabaseSync(path)
    db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS work_input (
        site TEXT PRIMARY KEY, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS as_history (
        site TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL,
        as_of TEXT NOT NULL, stats TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(site, run_id), UNIQUE(site, revision)
      );
      CREATE TABLE IF NOT EXISTS as_latest (
        site TEXT PRIMARY KEY, run_id TEXT NOT NULL,
        FOREIGN KEY(site,run_id) REFERENCES as_history(site,run_id)
      );
    `)
    for (const { id } of sites) {
      db.prepare('INSERT OR IGNORE INTO work_input VALUES (?,?)').run(id, JSON.stringify(demoInput(id)))
    }
  }

  nextRequest(siteId) {
    const input = this.#db.prepare('SELECT data FROM work_input WHERE site=?').get(siteId)
    check(input, '没有该厂区的排产输入。', 404)
    const { n } = this.#db.prepare('SELECT coalesce(max(revision),0) AS n FROM as_history WHERE site=?').get(siteId)
    return { siteId, revision: n + 1, input: JSON.parse(input.data) }
  }

  commit({ siteId, revision }, schedule) {
    const { stats } = normalizePlan(schedule)
    const runId = 'AS-' + siteId.toUpperCase() + '-' + String(revision).padStart(5, '0')
    // 压缩演示时间，每轮向前推进一分钟，现场使用 Ocean 实际的发布时间。
    const asOf = stamp(wallTime(schedule.base_time, 'base_time') + (revision - 1) * 60000)
    const db = this.#db
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = db.prepare('SELECT max(revision) AS n FROM as_history WHERE site=?').get(siteId)
      check((current.n || 0) + 1 === revision, '批次已变化，请刷新排产记录。', 409)
      db.prepare('INSERT INTO as_history VALUES (?,?,?,?,?,?)')
        .run(siteId, runId, revision, asOf, JSON.stringify(stats), JSON.stringify(schedule))
      db.prepare(`INSERT INTO as_latest VALUES (?,?)
        ON CONFLICT(site) DO UPDATE SET run_id=excluded.run_id`).run(siteId, runId)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return { siteId, runId, asOf, source: 'demo', schedule }
  }

  catalog({ id, name }) {
    const latest = this.#db.prepare('SELECT run_id FROM as_latest WHERE site=?').get(id)
    const rows = this.#db.prepare('SELECT run_id,as_of,stats FROM as_history WHERE site=? ORDER BY revision DESC').all(id)
    return {
      id, name, latestRunId: latest?.run_id,
      runs: rows.map(r => ({ id: r.run_id, asOf: r.as_of, source: 'demo', ...JSON.parse(r.stats) })),
    }
  }

  previousId(siteId, runId) {
    const pair = this.#db.prepare(`SELECT prev.run_id AS previous FROM as_history selected
      LEFT JOIN as_history prev ON prev.site=selected.site AND prev.revision=selected.revision-1
      WHERE selected.site=? AND selected.run_id=?`).get(siteId, runId)
    check(pair, '该厂区没有此排产批次。', 404)
    return pair.previous
  }

  read(siteId, runId) {
    const row = this.#db.prepare('SELECT as_of,result FROM as_history WHERE site=? AND run_id=?').get(siteId, runId)
    check(row, '该厂区没有此排产批次。', 404)
    return { siteId, runId, asOf: row.as_of, source: 'demo', schedule: JSON.parse(row.result) }
  }

  detail(siteId, runId) {
    return scheduleDetail(siteId, runId, normalizePlan(this.read(siteId, runId).schedule))
  }

  close() { this.#db.close() }
}

// 试排页和问答共享同一个只读快照。既不打开演示库，也不复制原始求解结果。
export function trialView(store) {
  return {
    catalog({ id, name }) {
      const runs = store.list(id).map(({ id, asOf, taskCount, partCount, machineCount }) =>
        ({ id, asOf, taskCount, partCount, machineCount, source: 'trial' }))
      return { id, name, runs, latestRunId: runs[0]?.id }
    },
    previousId(siteId, runId) {
      check(store.list(siteId).some(run => run.id === runId), '该试排批次不存在，请刷新页面。', 404)
      return null
    },
    detail(siteId, runId) {
      const { plan } = store.select(siteId, runId, null, { deferPrevious: true })
      return scheduleDetail(siteId, runId, plan)
    },
  }
}

function scheduleDetail(siteId, runId, plan) {
  const rows = plan.tasks.map(t => {
    const group = plan.groups[t.group]
    return {
      taskId: t.id, orderId: group.business, partCode: t.part, stage: t.stage,
      process: t.code, machineName: plan.machines[t.machine].name, start: stamp(t.start),
      end: stamp(t.end), due: stamp(group.due), late: group.finish > group.due,
    }
  })
  return {
    siteId, runId, rows, groupCount: plan.groups.length,
    lateGroups: plan.groups.filter(g => g.finish > g.due).length,
  }
}
