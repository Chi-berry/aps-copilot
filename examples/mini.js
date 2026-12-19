/** 单批排产问答。可传一条问题，或在终端逐行提问。退出即释放，不启动 HTTP 服务。 */
import { createInterface } from 'node:readline'
import { createScheduleAgent } from '../src/agent.js'
import { deepseekModel } from '../src/deepseek-key.js'
import { Conversations } from '../src/chat.js'
import { RequestError } from '../src/schedule.js'
import { singlePlan } from '../src/trial.js'

const args = process.argv.slice(2)
if (args.includes('--offline') || args.includes('--model')) throw new Error('请直接运行 npm run mini，问答需连接 DeepSeek。')
const question = args.filter(a => !['--deepseek', '--stats', '--synthetic'].includes(a)).join(' ').trim()
const { plan, trial } = singlePlan(args)
const model = { ...deepseekModel(process.env, true), privateData: trial }
console.error('DSH Mini · ' + (trial ? '本机历史试排' : '内置演示数据') + ' · 基准 ' + plan.baseTime + ' · ' + plan.tasks.length + ' 项任务')
console.error('DeepSeek V4.1 Flash · 提问会发送至官方 API，按调用计费，请勿输入敏感信息。')
const conversations = new Conversations({ limit: 1 })
const runtime = await createScheduleAgent()

async function ask(text) {
  if (!text || text.length > 500) {
    console.error('请提供 1–500 个字符的排产问题。')
    return
  }
  let trace
  const result = await conversations.ask(runtime, { key: 'terminal', snapshot: { plan }, question: text, model,
    onTrace: info => { trace = info } })
  console.log(result.answer)
  if (result.rows) {
    console.log(result.columns.join('\t'))
    for (const row of result.rows) console.log(row.join('\t'))
  }
  if (args.includes('--stats')) console.error(JSON.stringify({
    trace, ...runtime.stats(), rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  }))
}

try {
  if (question) await ask(question)
  else {
    const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)
    const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: tty, historySize: 0 })
    if (tty) {
      console.log('输入 /clear 清除上下文，/exit 退出。')
      lines.prompt()
    }
    try {
      for await (const line of lines) {
        const text = line.trim()
        if (text === '/exit') break
        if (text === '/clear') {
          conversations.clear()
          console.log('上下文已清除。')
        } else if (text) {
          try { await ask(text) }
          catch (error) {
            if (!(error instanceof RequestError)) throw error
            console.error(error.message)
            if (!tty) process.exitCode = 1
          }
        }
        if (tty) lines.prompt()
      }
    } finally { lines.close() }
  }
} finally {
  conversations.clear()
  await runtime.close()
}
