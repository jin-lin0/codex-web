import { api, readEvents } from './api.js'
import { defaultMode, relayHandoff } from './rules.js'
import { startPreferences } from './storage.js'

export function projectRef(project) {
  if (!project) return null
  const { id, name, extra = [] } = project
  return { id, name, extra: extra.map(({id, name}) => ({id, name})) }
}

// Defaults preselect the next turn. They never grant access or change a live job.
export function applyChatDefaults(chat, mode) {
  const defaults = startPreferences()
  chat.mode = mode ?? (defaults.mode==='auto' ? chat.mode : defaults.mode)
  chat.goalLimit = defaults.goal ? defaults.limit : undefined
  chat.confirmation = undefined
  return chat
}

export function newChat(profile = '', project = null, mode) {
  return applyChatDefaults({
    id: crypto.randomUUID(), profile, model: '', effort: '', revision: 0, route: '', messages: [],
    project: projectRef(project)
  }, mode)
}

export function nameOf(chat) {
  return chat.name || chat.messages[0]?.text.trim().replace(/\s+/g, ' ').slice(0, 55)
    || (chat.draftImages?.length || chat.preparing ? '图片草稿' : '新对话')
}

// A job owns the pending turn, never DOM nodes. It can run in a background chat.
export function beginTurn(chat, prompt, retry = false) {
  let images=chat.draftImages
  if (retry) {
    const last = chat.messages.at(-1)
    if (!last?.error && !last?.stopped) throw new Error('只能重试未完成的回答。')
    prompt = chat.messages.at(-2).text
    images = chat.messages.at(-2).images
    chat.messages.splice(-2)
  }
  const answer = { role: 'assistant', text: '', stopped: true }
  if (!images?.length) images=undefined
  chat.messages.push({ role: 'user', text: prompt, images }, answer)
  chat.updated = Date.now()
  const mode=chat.mode || defaultMode(chat.project)
  const goalLimit=mode==='chat' ? undefined : chat.goalLimit
  delete chat.goalLimit
  const { id, profile, model, effort, route, revision } = chat
  return {
    goal:goalLimit ? {state:'running',used:0,limit:goalLimit} : undefined,
    answer, since:chat.updated, queue:[], controller: new AbortController(), approvals: new Map(), replacements: 0, stepVersion: 0,
    status: '正在连接 ' + profile + '…',
    request: { id, profile, goalLimit, runId:crypto.randomUUID(), handoff:!!chat.handoff, model, effort, route, revision, mode,
      ...(chat.confirmation?.mode===mode && {[mode+'Route']:chat.confirmation.route}), projectId: chat.project?.id,
      additionalProjectIds: chat.project?.extra?.map(p => p.id), prompt, images }
  }
}

function finishSteps(answer) {
  for (const step of answer.steps ?? []) {
    if (step.status === 'inProgress') step.status = 'unknown'
  }
}

function finish(chat,job,data) {
  chat.revision = data.revision
  chat.stored = data.stored
  chat.native = data.native
  chat.stats = data.stats
  job.answer.usage = data.usage
  job.answer.stopped = !!data.interrupted
  if (data.stats?.goal) {
    job.answer.goalState=data.stats.goal.state
    Object.assign(job.answer,relayHandoff(data.stats))
  }
  job.unsent = data.unsent
  job.unsentImages = data.unsentImages
}

function receive(chat, job, data) {
  const answer = job.answer
  switch (data.type) {
    case 'snapshot': {
      const {prompt,prior,steers,queue,mode,model,effort,revision,route,project} = data
      Object.assign(chat,{mode,model,effort,revision,route,project,depth:data.recent,historyCursor:data.historyCursor,
        moreHistory:!!data.moreHistory || revision>0 && !prior.length})
      job.since = data.updated || job.since
      job.request.prompt = prompt
      job.answer = {role:'assistant',text:'',stopped:true}
      job.goal=data.goal
      chat.messages = [...prior,{role:'user',text:[prompt,...steers].join('\n'),images:data.images,goalStep:data.goalStep},job.answer]
      job.approvals.clear()
      job.queue = queue
      job.started = false
      break
    }
    case 'next':
      finishSteps(answer)
      finish(chat,job,data.end)
      job.request.prompt = data.prompt
      job.answer = {role:'assistant',text:'',stopped:true}
      job.goal=data.goal
      chat.messages.push({role:'user',text:data.prompt,images:data.images,goalStep:data.goalStep},job.answer)
      job.approvals.clear()
      job.queue = data.queue
      job.started = false
      job.status = data.goalStep==='review' ? '正在核对目标…' : data.goalStep ? '正在继续目标…' : '正在发送下一条消息…'
      break
    case 'status': job.request.runId = data.runId; break
    case 'started': job.started = answer.started = true; break
    case 'usage': chat.stats = data.stats; break
    case 'queue': job.queue = data.queue; break
    case 'changes': answer.changes = data.changes; break
    case 'steered': {
      const user=chat.messages.at(-2)
      user.text += '\n'+data.text
      if (data.images) user.images=(user.images || []).concat(data.images)
      job.status='补充已接收，等待当前步骤完成…'
      break
    }
    case 'ready':
      chat.route = data.route
      if (data.native) chat.native = chat.stored = true
      chat.sensitiveTool=!!data.sensitiveTool
      chat.project = data.project ?? chat.project
      chat.stats = data.stats
      chat.handoff = false
      if (data.rotated) Object.assign(chat.messages.at(-2),{handoff:true,handoffNote:data.handoffNote})
      answer.provider = data.providerName || data.provider
      answer.model = data.model
      answer.effort = data.effort
      job.status = data.rotated ? '已交接至新线程，正在回答…'
        : data.restored === 'native' ? '已恢复 Codex 线程，正在回答…'
        : data.resumed ? '已恢复历史问答，正在回答…' : '正在等待回答…'
      break
    case 'warning': job.warning = data.message; break
    case 'delta': job.status = ''; answer.text += data.text; break
    case 'replace': job.status = ''; answer.text = data.text; job.replacements++; break
    case 'retry': job.status = '连接中断，Codex 正在重试…'; break
    case 'compacted': answer.compacted = true; job.status = 'Codex 已压缩上下文，正在继续…'; break
    case 'activity': job.status = data.status; break
    case 'step':
      answer.steps ??= []
      answer.steps[data.index] = data.step
      job.stepVersion++
      break
    case 'approval': job.approvals.set(data.requestId,data); break
    case 'resolved': job.approvals.delete(data.requestId); job.status = '正在继续…'; break
    case 'done': finish(chat,job,data); return true
    case 'error':
      job.unsent = data.unsent
      job.unsentImages = data.unsentImages
      throw Object.assign(new Error(data.message),{code:data.code,terminal:true})
    default: break
  }
}

export function ticket(job) {
  const {id,profile,runId} = job.request
  return {id,profile,runId}
}

export async function runTurn(chat, job, changed, request = api) {
  let watch = job.watch
  try {
    for (let attempt=0;;attempt++) {
      try {
        const stream = await request(watch?'watch':'ask',watch?{...ticket(job),...(job.recent && {recent:job.recent})}:job.request,job.controller.signal)
        for await (const data of readEvents(stream)) {
          if (receive(chat,job,data)) return
          changed(data.type,data)
        }
        throw new Error('回答意外中断。')
      } catch (error) {
        if (job.detached) return
        if (error.terminal || error.code || error.http || request !== api || attempt>=4) throw error
        watch = true
        job.status = '连接中断，正在重新连接任务…'
        changed('activity')
        await new Promise(resolve=>setTimeout(resolve,500*(attempt+1)))
      }
    }
  } catch (error) {
    if (job.goal) {
      job.answer.goalState=error.code==='interrupted'?'stopped':'error'
      chat.stats={...chat.stats,goal:{...job.goal,state:job.answer.goalState}}
    }
    if (error.code === 'interrupted') return
    if (error.code === 'ended' || error.code === 'running') job.reload = true
    if (error.code === 'projectExpired') job.projectExpired = true
    if (error.code === 'historyChanged') chat.stale = true
    if (error.code === 'routeChanged' || error.code === 'historyMissing') job.answer.needsNewChat = true
    job.answer.error = error instanceof TypeError || error instanceof SyntaxError
      ? '回答意外中断，请重新打开对话查看进度。' : error.message
    job.answer.stopped = false
  } finally {
    job.approvals.clear()
    finishSteps(job.answer)
  }
}
