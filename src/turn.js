import { WebError, turnFailure } from './validation.js'
import { Approvals } from './approvals.js'
import { projectActivity } from './activity.js'

const timeoutMs = 10 * 60 * 1000

// turn/start retains overrides on the thread. In particular, effort: null
// keeps the previous effort. Only resetting the mode's reasoning_effort
// restores an unspecified CLI default after a temporary choice.
function turnOptions({ model, effort }, previous) {
  if (!effort && previous?.effort && model) {
    return { collaborationMode: { mode: 'default', settings: {
      model, reasoning_effort: null, developer_instructions: null
    } } }
  }
  return { ...(model && model !== previous?.model ? { model } : {}),
    ...(effort && effort !== previous?.effort ? { effort } : {}) }
}

export function runTurn(session, prompt, options, emit) {
  const { rpc, threadId } = session
  return new Promise((resolve, reject) => {
    const messages = new Map()
    const approvals = session.project ? new Approvals(emit, session.project.paths, session.project) : null
    const activity = session.project && projectActivity(session.project.paths, emit)
    session.approvals = approvals
    let turnId, lastMessage, outputSize = 0
    let usage = null
    const timeout = setTimeout(() => fail(new WebError('回答超过 10 分钟，已停止。请缩短问题后重试。', 504)), timeoutMs)

    function clear() {
      clearTimeout(timeout)
      session.approvals = null
      rpc.onRequest = () => false
      rpc.onEvent = () => {}
      rpc.onClose = () => {}
    }
    function fail(error) {
      clear()
      reject(error)
    }
    function update(id, text, append) {
      if (typeof text !== 'string' || typeof id !== 'string') return
      const old = messages.get(id) ?? ''
      if (append ? !text : old === text) return
      const next = append ? old + text : text
      outputSize += next.length - old.length
      if (outputSize > 2000000) return fail(new WebError('回答过长，已停止生成。'))
      const first = !messages.has(id)
      messages.set(id, next)
      if (first) lastMessage = id
      if (id === lastMessage && (append || next.startsWith(old))) {
        const part = append ? text : next.slice(old.length)
        emit({ type: 'delta', text: (first && messages.size > 1 ? '\n\n' : '') + part })
      } else emit({ type: 'replace', text: [...messages.values()].join('\n\n') })
    }

    rpc.onClose = () => fail(session.stopReason ?? new WebError('Codex 已断开，重新发送即可恢复对话。', 502))
    rpc.onRequest = (request, reply) => {
      if (!approvals || !turnId || request.params?.threadId !== threadId || request.params.turnId !== turnId) return false
      return approvals.request(request, reply)
    }
    rpc.onEvent = (method, event) => {
      if (event.threadId !== threadId) return
      const id = event.turnId ?? event.turn?.id
      if (turnId && id && turnId !== id) return
      if (method === 'turn/started') turnId = id
      if (approvals) {
        approvals.observe(method, event)
        activity(method, event)
        const tool = event.item?.type
        if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(tool)) {
          if (method === 'item/started') {
            const status = tool === 'commandExecution' ? '正在运行命令…' : tool === 'fileChange' ? '正在编辑文件…' : '正在使用工具…'
            emit({ type: 'activity', status })
          }
          if (method === 'item/completed') emit({ type: 'activity', status: '正在处理结果…' })
        }
      }
      if (method === 'item/agentMessage/delta') update(event.itemId, event.delta, true)
      if (method === 'item/completed' && event.item?.type === 'agentMessage') {
        update(event.item.id, event.item.text, false)
      }
      if (method === 'thread/tokenUsage/updated') {
        const n = event.tokenUsage?.last?.totalTokens
        if (Number.isSafeInteger(n)) usage = n
      }
      if (method === 'error') {
        if (event.willRetry) emit({ type: 'retry' })
        else fail(new WebError(turnFailure(event.error?.codexErrorInfo), 502))
      }
      if (method === 'turn/completed') {
        if (event.turn.status !== 'completed') {
          return fail(new WebError(turnFailure(event.turn.error?.codexErrorInfo), 502))
        }
        if (!outputSize) {
          for (const item of event.turn.items ?? []) {
            if (item.type === 'agentMessage') update(item.id, item.text, false)
          }
        }
        if (!outputSize) return fail(new WebError('服务没有返回文本，请检查模型或重试。', 502))
        session.turnId = event.turn.id
        if (!session.project) session.answer = {role:'assistant',text:[...messages.values()].join('\n\n'),
          provider:session.info.providerName,model:options.model,effort:options.effort,usage}
        clear()
        resolve(usage)
      }
    }
    rpc.call('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
      ...turnOptions(options, session.lastOptions ?? session.info) }, 'Codex 拒绝了本次请求，请检查模型和推理强度。')
      .then(result => { turnId = result.turn.id })
      .catch(fail)
  })
}
