import { api, readEvents } from './api.js'
import { defaultMode, relayHandoff, splitReply } from './rules.js'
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
  chat.goalPersistent = defaults.goal && defaults.persistent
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

export function lastTurnStart(messages) {
  return messages.findLastIndex(m=>m.role==='user' && !m.steer)
}

// Retrying resends the whole task, including text and images added mid-turn.
export function lastInput(messages) {
  const inputs = messages.slice(lastTurnStart(messages)).filter(m=>m.role==='user')
  const images = inputs.flatMap(m=>m.images || [])
  return {text:inputs.map(m=>m.text).join('\n'),images:images.length ? images : undefined}
}

// A job owns the pending turn, never DOM nodes. It can run in a background chat.
export function beginTurn(chat, prompt, retry = false) {
  let images=chat.draftImages
  const retryAnalysis=retry?.analysisVersion
  if (retryAnalysis) {
    prompt=''
    images=undefined
  } else if (retry) {
    const last = chat.messages.at(-1)
    if (!last?.error && !last?.stopped) throw new Error('只能重试未完成的回答。')
    const input = lastInput(chat.messages)
    prompt = input.text
    images = input.images
    // An unfinished turn with accepted additions is already in history.
    // Keep it visible when resending, just as it will appear on reload.
    if (!chat.stored || !chat.messages.at(-2)?.steer) {
      chat.messages.splice(lastTurnStart(chat.messages))
    }
  }
  const answer = retryAnalysis ? chat.messages.at(-1) : { role: 'assistant', text: '', stopped: true }
  if (!images?.length) images=undefined
  if (!retryAnalysis) chat.messages.push({ role: 'user', text: prompt, images }, answer)
  chat.updated = Date.now()
  const mode=chat.mode || defaultMode(chat.project)
  const goalLimit=mode==='chat' || retryAnalysis ? undefined : chat.goalLimit
  const persistent=!!goalLimit && chat.goalPersistent===true
  delete chat.goalLimit
  delete chat.goalPersistent
  const { id, profile, model, effort, route, revision } = chat
  return {
    reanalyzing:!!retryAnalysis,
    goal:retryAnalysis ? chat.stats?.goal : goalLimit ? {state:'running',used:0,limit:goalLimit,persistent} : undefined,
    answer, since:chat.updated, queue:[], steers:[], controller: new AbortController(), approvals: new Map(), replacements: 0, stepVersion: 0,
    status: '正在连接 ' + profile + '…',
    request: { id, profile, goalLimit, ...(persistent && {goalPersistent:true}),runId:crypto.randomUUID(), retryAnalysis, handoff:!retryAnalysis && !!chat.handoff, model, effort, route, revision, mode,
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
  job.answer.stopped = !job.reanalyzing && !!data.interrupted
  if (data.stats?.goal) {
    if (!job.reanalyzing || !data.interrupted) job.answer.goalState=data.stats.goal.state
    if (data.stats.goal.analysis || (job.reanalyzing && !data.interrupted)) job.answer.analysis=data.stats.goal.analysis
    if (data.stats.goal.retry) job.answer.goalRetry=true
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
      job.steers = steers
      job.reanalyzing=!!data.reanalyzing
      if (job.reanalyzing) {
        if (prior.at(-1)?.role!=='assistant') throw Object.assign(new Error('请重新打开对话核对进度。'),{code:'ended'})
        chat.messages=prior
        job.answer=prior.at(-1)
      } else {
        const reply = splitReply(data.text || '',steers)
        job.answer = {role:'assistant',text:reply.text,stopped:true}
        chat.messages = [...prior,{role:'user',text:prompt,images:data.images,goalStep:data.goalStep},...reply.messages,job.answer]
      }
      job.goal=data.goal
      job.approvals.clear()
      job.queue = queue
      job.started = false
      break
    }
    case 'next':
      finishSteps(answer)
      finish(chat,job,data.end)
      job.reanalyzing=false
      job.request.prompt = data.prompt
      job.steers = []
      job.answer = {role:'assistant',text:'',stopped:true}
      job.goal=data.goal
      chat.messages.push({role:'user',text:data.prompt,images:data.images,goalStep:data.goalStep},job.answer)
      job.approvals.clear()
      job.queue = data.queue
      job.started = false
      job.status = ({review:'正在核对目标…',retry:'正在重试…',suggestion:'正在核实分析建议…'})[data.goalStep]
        || (data.goalStep ? '正在继续目标…' : '正在发送下一条消息…')
      break
    case 'status': job.request.runId = data.runId; break
    case 'started': job.started = answer.started = true; break
    case 'usage': chat.stats = data.stats; break
    case 'queue': job.queue = data.queue; break
    case 'changes': answer.changes = data.changes; break
    case 'steered': {
      const offset = data.offset ?? (job.steers.at(-1)?.offset || 0) + answer.text.length
      job.steers.push({text:data.text,images:data.images,offset})
      const before = answer.text.trimEnd()
      if (before) chat.messages.splice(-1,0,{role:'assistant',text:before,interim:true})
      chat.messages.splice(-1,0,{role:'user',text:data.text,images:data.images,steer:true})
      answer.text = ''
      job.replacements++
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
      if (job.reanalyzing) {
        job.goal=data.stats.goal
        job.status='正在重新分析…'
        break
      }
      if (data.rotated) Object.assign(chat.messages[lastTurnStart(chat.messages)],{handoff:true,handoffNote:data.handoffNote})
      answer.provider = data.providerName || data.provider
      answer.model = data.model
      answer.effort = data.effort
      job.status = answer.text ? '' : data.rotated ? '已交接至新线程，正在回答…'
        : data.restored === 'native' ? '已恢复 Codex 线程，正在回答…'
        : data.resumed ? '已恢复历史问答，正在回答…' : '正在等待回答…'
      break
    case 'warning': job.warning = data.message; break
    case 'delta':
      job.status = ''
      answer.text += job.steers.length && !answer.text ? data.text.replace(/^\n\n/,'') : data.text
      break
    case 'replace': {
      if (data.offsets) job.steers.forEach((input,i)=>{ input.offset=data.offsets[i] })
      const reply = splitReply(data.text,job.steers)
      if (job.steers.length) {
        const start = lastTurnStart(chat.messages)+1
        chat.messages.splice(start,chat.messages.length-start-1,...reply.messages)
      }
      job.status = ''
      answer.text = reply.text
      job.replacements++
      break
    }
    case 'retry': job.status = '连接中断，Codex 正在重试…'; break
    case 'compacted': answer.compacted = true; job.status = 'Codex 已压缩上下文，正在继续…'; break
    case 'activity':
      job.status = data.status
      if (data.goal) job.goal=data.goal
      break
    case 'step':
      answer.steps ??= []
      answer.steps[data.index] = data.step
      job.stepVersion++
      break
    case 'approval': job.approvals.set(data.requestId,data); break
    case 'resolved': job.approvals.delete(data.requestId); job.status = '正在继续…'; break
    case 'done': finish(chat,job,data); return true
    case 'error':
      if (data.revision!==undefined) finish(chat,job,data)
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
    if (job.reanalyzing) {
      job.reload=['ended','running','historyChanged','interrupted'].includes(error.code)
      if (error.code==='projectExpired') job.projectExpired=true
      if (!job.reload) {
        job.warning=error.message
        changed('warning')
      }
      return
    }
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
