/** 单工具 dsh 宿主。共享插件，每轮独立 Agent 和 Session，不挂磁盘会话后端。 */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

// 仅接受 dsh 在会话上设置的 ID。问句、模型输出和工具参数都不能决定请求归属。
class PlannerAdapter extends LlmAdapter {
  constructor(requests, name) {
    super()
    this.requests = requests
    this.name = name
  }

  async *stream({ messages, sessionId, signal }) {
    const question = messages.findLast(m => m.role === 'user').content[0].text
    const args = JSON.stringify(await this.requests.get(sessionId).plan(question, signal))
    const id = randomUUID()
    const name = this.name
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export async function createDsh({ persona, tool }) {
  const ctx = new Context()
  const requests = new Map()
  let closed = false
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionData)
    await ctx.plugin(SessionProjection)
    await ctx.plugin(SystemPrompt, {
      personaPrefix: persona, includeHarnessIdentity: false, includeRuntimeContext: false,
    })
    await ctx.plugin(Tools)
    ctx.tools.setRoot(new NativeToolRegistry())
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { maxParallelToolCalls: 1 })
    ctx.llm.registerAdapter(['local'], new PlannerAdapter(requests, tool.name))
    ctx.tools.register(defineTool({
      ...tool,
      async execute(args, exec) {
        exec.concludeTurn()
        return requests.get(exec.agent.id).query(args)
      },
    }))
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }

  async function run({ question, plan, query, onTrace }) {
    if (closed) throw new Error('dsh 已关闭')
    const sessionId = randomUUID()
    let handle, failure
    // 每个阶段至多执行一次。保留真实异常供业务层处理，避免写入会话。
    const once = fn => async (...args) => {
      if (!fn) throw new Error('禁止重复执行')
      const action = fn
      fn = null
      try { return await action(...args) }
      catch (error) {
        failure = { error }
        throw new Error('工具执行失败')
      }
    }
    requests.set(sessionId, { plan: once(plan), query: once(query) })
    try {
      handle = await ctx.agents.create({ sessionId, agentOptions: { provider: 'local', model: 'planner' } })
      const { agent } = handle
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }))
      await agent.whenIdle()
      if (failure) throw failure.error
      const events = agent.session.snapshotEvents()
      onTrace?.(events.map(event => event.type))
      const end = events.find(event => event.type === 'turn/end')
      const result = events.find(event => event.type === 'tool/result')?.data
      if (end?.data.reason.kind !== 'completed' || result?.message.isError || !result?.meta) {
        throw new Error('dsh 未返回有效结果')
      }
      return result.meta
    } finally {
      try { await handle?.dispose() }
      finally { requests.delete(sessionId) }
    }
  }

  return {
    run,
    stats: () => ({ requests: requests.size, agents: ctx.agents.list().length, sessions: ctx.sessions.list().length }),
    async close() {
      if (closed) return
      closed = true
      await ctx.fiber.dispose()
    },
  }
}
