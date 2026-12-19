import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, normalizePlan } from './schedule.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const pointer = resolve(root, '.local/trial.json')

// 路径只能来自本地启动配置。已指定的文件失效时停止启动，避免误用演示工单。
export function trialFile(args = process.argv.slice(2)) {
  if (args.includes('--synthetic')) return
  let path = process.env.APS_SAMPLE_PATH
  if (path === undefined) {
    if (!existsSync(pointer)) return
    try { path = JSON.parse(readFileSync(pointer, 'utf8').replace(/^\uFEFF/, '')).file }
    catch { throw new Error('无法读取 .local/trial.json，请检查 JSON 格式和权限。') }
  }
  check(typeof path === 'string' && path.trim(), '请在 APS_SAMPLE_PATH 或 .local/trial.json 的 file 中指定试排文件。')
  return resolve(root, path)
}

export function readSchedule(file) {
  const stat = statSync(file, { throwIfNoEntry: false })
  check(stat?.isFile(), '找不到指定的排程结果，请检查本地文件配置。')
  check(stat.size <= 32 * 1024 ** 2, '单批文件超过 32 MiB，请只保留业务字段。')
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }
  catch { throw new Error('无法读取排程结果，请检查权限和 JSON 格式。') }
}

export function singlePlan(args) {
  const file = trialFile(args)
  const plan = normalizePlan(readSchedule(file ?? resolve(root, 'examples/schedule.json')))
  return { plan, trial: !!file }
}
