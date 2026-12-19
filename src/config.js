import { readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { check, identifier, label } from './schedule.js'
import { deepseekModel } from './deepseek-key.js'

export const configPath = process.env.APS_CONFIG || 'config/sites.json'

export function loadConfig(file = configPath) {
  let config
  try {
    config = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error('请先运行 npm run init 创建 config/sites.json，或检查 APS_CONFIG 指向的文件。')
  }
  const ids = new Set()
  const keys = new Set()
  function uniqueKey(key) {
    check(typeof key === 'string' && /^[a-zA-Z0-9_.-]{24,128}$/.test(key) && !keys.has(key),
      '读写口令均须独立，使用 24–128 位字母、数字、下划线、短横线或点。')
    keys.add(key)
  }
  check(Array.isArray(config?.sites) && config.sites.length, '至少配置一个厂区')
  for (const site of config.sites) {
    identifier(site?.id, '厂区 ID')
    check(!ids.has(site.id), '厂区 ID 重复')
    ids.add(site.id)
    label(site.name, '厂区名', 48)
    uniqueKey(site.readToken)
    uniqueKey(site.pushToken)
    if (site.historyToken !== undefined) uniqueKey(site.historyToken)
  }
  if (config.allReadToken !== undefined) uniqueKey(config.allReadToken)
  return { sites: config.sites, allReadToken: config.allReadToken }
}

export function loadModel(env) {
  check(!env.APS_MODEL_PROVIDER || env.APS_MODEL_PROVIDER === 'deepseek', '当前问答仅支持 DeepSeek 官方模型')
  return deepseekModel(env, env === process.env && env.NODE_ENV !== 'production')
}
export function authorizedSites(config, header, push, history = false) {
  if (config.demo && !push && !history) return config.sites
  const supplied = Buffer.from(/^Bearer ([a-zA-Z0-9_.-]{24,128})$/i.exec(header || '')?.[1] || '')
  function matches(key) {
    return !!key && supplied.length === key.length && timingSafeEqual(supplied, Buffer.from(key))
  }
  if (!push && !history && matches(config.allReadToken)) return config.sites
  const key = history ? 'historyToken' : push ? 'pushToken' : 'readToken'
  const sites = config.sites.filter(site => matches(site[key]))
  check(sites.length, '请提供有效的' + (push ? '推送' : '访问') + '口令。', 401)
  return sites
}
