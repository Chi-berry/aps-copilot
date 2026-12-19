import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { check, identifier, label } from './schedule.js'
import { configPath } from './config.js'

const specs = process.argv.slice(2)
if (!specs.length) specs.push('plant1=一厂')
const token = () => randomBytes(32).toString('base64url')
const sites = specs.map(s => {
  const [id, name] = s.split('=')
  return { id: identifier(id, '厂区 ID'), name: label(name, '厂区名', 48),
    readToken: token(), pushToken: token(), historyToken: token() }
})
check(new Set(sites.map(s => s.id)).size === sites.length, '厂区 ID 重复')
mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
writeFileSync(configPath, JSON.stringify({ sites, allReadToken: token() }, null, 2) + '\n',
  { flag: 'wx', mode: 0o600 })
console.log('已创建 ' + configPath + '。请妥善保管，不要提交到代码库。')
