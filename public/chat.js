import { api, readEvents } from './api.js'
import { recentContext } from './storage.js'
import { defaultMode } from './rules.js'

export function projectRef(project) {
  if (!project) return null
  const { id, name, extra = [] } = project
  return { id, name, extra: extra.map(({id, name}) => ({id, name})) }
}

export function newChat(profile = '', project = null, mode) {
  return {
    id: crypto.randomUUID(), profile, mode, model: '', effort: '', revision: 0, route: '', messages: [],
    // Keep absolute paths and transient approvals out of the browser's history records.
    project: projectRef(project)
  }
}

export function nameOf(chat) {
  return chat.name || chat.messages[0]?.text.trim().replace(/\s+/g, ' ').slice(0, 55) || '新对话'
}

// A job owns the pending turn, never DOM nodes. It can run in a background chat.
export function beginTurn(chat, prompt, retry = false) {
  if (retry) {
    const last = chat.messages.at(-1)
    if (!last?.error && !last?.stopped) throw new Error('只能重试未完成的回答。')
    prompt = chat.messages.at(-2).text
    chat.messages.splice(-2)
  }
  const history = recentContext(chat.messages)
  const answer = { role: 'assistant', text: '', stopped: true }
  chat.messages.push({ role: 'user', text: prompt }, answer)
  chat.updated = Date.now()
  const { id, profile, model, effort, revision } = chat
  // Older records stored only the destination digest, alongside the pinned profile.
  const route = /^[a-f0-9]{64}$/.test(chat.route) ? profile + ':' + chat.route : chat.route
  return {
    answer, controller: new AbortController(), approvals: new Map(), replacements: 0, stepVersion: 0,
    status: '正在连接 ' + profile + '…',
    request: { id, profile, model, effort, route, revision, mode:chat.mode || defaultMode(chat.project),
      enhancedRoute: chat.enhancedRoute, projectId: chat.project?.id,
      additionalProjectIds: chat.project?.extra?.map(p => p.id), prompt, history }
  }
}

export async function runTurn(chat, job, changed, request = api) {
  const { answer, controller } = job
  try {
    const stream = await request('ask', job.request, controller.signal)
    for await (const data of readEvents(stream)) {
      if (controller.signal.aborted) return
      switch (data.type) {
        case 'ready':
          chat.route = data.route
          answer.provider = data.providerName || data.provider
          answer.model = data.model
          answer.effort = data.effort
          job.status = data.resumed ? '已恢复近期上下文，正在回答…' : '正在等待回答…'
          break
        case 'delta': job.status = ''; answer.text += data.text; break
        case 'replace': job.status = ''; answer.text = data.text; job.replacements++; break
        case 'retry': job.status = '连接中断，Codex 正在重试…'; break
        case 'activity': job.status = data.status; break
        case 'step':
          answer.steps ??= []
          answer.steps[data.index] = data.step
          job.stepVersion++
          break
        case 'approval': job.approvals.set(data.requestId, data); break
        case 'resolved':
          job.approvals.delete(data.requestId)
          job.status = '已处理审批，正在继续…'
          break
        case 'done':
          chat.revision = data.revision
          answer.usage = data.usage
          answer.stopped = false
          return
        case 'error': throw Object.assign(new Error(data.message), {code:data.code})
        default: continue
      }
      changed(data.type)
    }
    throw new Error('回答意外中断，可以重试。')
  } catch (error) {
    if (controller.signal.aborted) return
    if (error.code === 'projectExpired') job.projectExpired = true
    if (error.code === 'routeChanged') answer.needsNewChat = true
    answer.error = error instanceof TypeError || error instanceof SyntaxError
      ? '回答意外中断，可以重试。' : error.message
    answer.stopped = false
  } finally {
    job.approvals.clear()
    for (const step of answer.steps ?? []) {
      if (step.status === 'inProgress') step.status = 'unknown'
    }
  }
}
