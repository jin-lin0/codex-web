import { randomUUID } from 'node:crypto'
import { Goal } from './goal.js'
import { assignmentResult, teamProgress } from './team-tools.js'
import { validateChat, validateImages, check, chatId, fields, profileName, publicError, WebError } from './validation.js'
import { limits } from '../public/rules.js'
import { TaskClock, taskRow } from './tasks.js'
import { prepareDue } from './policy.js'
import { updateHandoffCounts } from './turn.js'
import { displayText } from './details.js'

// A job owns the CLI run. HTTP streams subscribe to a bounded projection of the
// latest turn, never to raw RPC events. Reconnecting must not resubmit a task.
class Job {
  constructor(body,team) {
    this.body = body
    this.team = team
    this.clock=new TaskClock()
    this.edits=new Map()
    this.conflicts=new Set()
    this.previousSteps=[]
    this.runId = body.runId || randomUUID()
    this.controller = new AbortController()
    this.listeners = new Set()
    this.queue = []
    this.automatic = false
    this.goal = body.retryAnalysis ? new Goal('',0,true)
      : body.goalLimit ? new Goal(body.prompt,body.goalLimit,body.goalPersistent) : null
    this.reset()
  }
  reset() {
    this.analyzing=false
    this.runStarted = Promise.withResolvers()
    this.pending = new Map()
    this.steps = []
    this.changes = null
    this.text = ''
    this.steers = []
    this.imageCount = this.body.images?.length || 0
    this.started = this.compacted = false
    this.status = this.ready = this.progress = this.usage = null
  }
  publish(event) {
    switch (event.type) {
      case 'status': this.status = event = {...event,runId:this.runId}; break
      case 'ready': this.ready = event; break
      case 'started': this.started = true; this.runStarted.resolve(); break
      case 'delta': this.text += event.text; this.progress = null; break
      case 'replace': {
        const end = event.previousEnd ?? this.text.length
        const change = event.text.length - this.text.length
        this.text = event.text
        this.progress = null
        if (this.steers.length) {
          const offsets = this.steers.map(input=>{
            // Keep positions inside a corrected item within its new bounds.
            let offset = input.offset && input.offset >= end ? input.offset + change : Math.min(input.offset,end+change)
            if (offset>0 && /[\uDC00-\uDFFF]/.test(this.text[offset])) offset--
            input.offset = offset
            return offset
          })
          event={type:'replace',text:this.text,offsets}
        }
        break
      }
      case 'step': this.steps[event.index] = event; break
      case 'changes': this.changes = event; break
      case 'compacted': this.compacted = true; break
      case 'activity': this.progress = event; this.analyzing=event.phase==='analysis'; break
      case 'usage': this.usage = event; break
      case 'approval': this.pending.set(event.requestId,event); break
      case 'resolved': this.pending.delete(event.requestId); break
      case 'steered':
        this.steers.push({text:event.text,images:event.images,offset:event.offset})
        this.imageCount += event.images?.length || 0
        this.goal?.update(event.text)
        break
    }
    this.clock.observe(event,this)
    if (event.type==='done' || event.type==='error') this.terminal=event
    for (const send of this.listeners) send(event)
  }
  summary() {
    const {profile,id,prompt,model,effort,mode,revision,route} = this.body
    return {id,profile,model,effort,revision,route,mode,runId:this.runId,
      ...(this.team && {teamKey:this.team.key,teamHost:this.team.host,waiting:this.pending.size>0,
        teamRole:this.team.coordinator?'lead':this.team.worker?'member':undefined}),
      name:this.team?.name || (this.goal?.objective ?? prompt).trim().slice(0,55) || '重新分析',project:this.ready?.project,updated:this.since,
      ...(this.body.retryAnalysis && {reanalyzing:true}),
      goal:this.wait?.goal || this.goal?.status(),goalStep:this.goal?.step}
  }
  remaining() {
    const images=this.queue.flatMap(item=>item.images || [])
    return {unsent:this.queue.map(item=>item.text),unsentImages:images.length ? images : undefined}
  }
  replay(send, prior, page) {
    send({type:'snapshot',...this.summary(),...page,prompt:this.body.prompt,images:this.body.images,prior,steers:this.steers,text:this.text,queue:this.queue})
    for (const e of [this.status,this.ready,this.started && {type:'started'},...this.steps,this.changes,
      this.usage,this.compacted && {type:'compacted'},this.progress,...this.pending.values()]) if (e) send(e)
  }
  attach(send, signal) {
    this.listeners.add(send)
    const detach = () => {
      this.listeners.delete(send)
      if (this.policy?.background === false && !this.listeners.size) this.controller.abort()
    }
    signal.addEventListener('abort',detach,{once:true})
    if (signal.aborted) detach()
  }
}

export class Jobs {
  #active = new Map()
  #recent=[]
  constructor(desk) { this.desk = desk }

  occupied(profile) {
    let count=0
    for (const job of this.#active.values()) {
      if ((!profile || job.body.profile===profile) && !job.team?.coordinator?.waiting && !job.wait) count++
    }
    return count
  }

  get available() { return this.desk.maxTasks-this.occupied() }

  waiting({id,profile}) {
    const job=this.#active.get(id)
    return !!job?.wait && job.body.profile===profile
  }

  // A sleeping goal has released its CLI session. Its last stats and policy
  // still decide whether to hand off when a reply or a timer wakes it.
  updateWaitingCounts(profile,policy) {
    for (const job of this.#active.values()) {
      if (!job.wait || job.body.profile!==profile) continue
      const {stats}=job.usage
      if (updateHandoffCounts({policy:job.policy,stats},policy)) job.publish({type:'usage',stats})
    }
  }

  // Reserve the slot synchronously before resolving. Several timers or
  // messages may arrive together when the computer wakes from sleep.
  wake() {
    const now=Date.now()
    for (const job of this.#active.values()) {
      const wait=job.wait
      if (!wait || job.controller.signal.aborted) continue
      const due=job.queue.length>0 || (wait.goal.state==='wait' && wait.goal.resumeAt<=now)
      if (due && this.available>0) {
        job.wait=null
        wait.resolve()
      } else {
        const status=due ? '等待执行名额' : wait.status
        if (job.progress?.status!==status) job.publish({type:'activity',phase:'waiting',status,goal:wait.goal})
      }
    }
    this.slotReleased?.()
  }

  async #waitForGoal(job,end) {
    const {signal}=job.controller
    const goal={...end.stats.goal}
    let status='等待你的答复 · 发送补充后继续'
    if (goal.state==='wait') {
      goal.resumeAt=Date.now()+goal.minutes*60000
      const at=new Date(goal.resumeAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})
      status=at+' 自动重试'
    }
    const {promise,resolve}=Promise.withResolvers()
    job.wait={goal,resolve,status}
    signal.addEventListener('abort',resolve,{once:true})
    let timer
    // Keep an idle HTTP stream alive and check wall time after system sleep.
    const tick=()=>{
      if (!job.wait || signal.aborted) return
      const remaining=goal.state==='wait' ? goal.resumeAt-Date.now() : Infinity
      if (remaining<=0) this.wake()
      if (!job.wait) return
      if (job.listeners.size) job.publish({type:'keepalive'})
      timer=setTimeout(tick,remaining>0 ? Math.min(60000,remaining) : 60000)
    }
    try {
      job.publish({type:'usage',stats:end.stats})
      job.publish({type:'activity',phase:'waiting',status,goal})
      this.wake()
      timer=setTimeout(tick,60000)
      await promise
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort',resolve)
      job.wait=null
    }
  }

  dashboard() {
    return {maxTasks:this.desk.maxTasks,occupied:this.occupied(),
      active:[...this.#active.values()].map(j=>taskRow(j)),recent:this.#recent}
  }

  remember(row) {
    this.#recent.unshift(row)
    this.#recent.length=Math.min(100,this.#recent.length)
  }

  forgetResult(profile,id) {
    this.#recent=this.#recent.filter(r=>r.profile!==profile || r.id!==id)
  }

  #observeWrites(job,changes) {
    if (!job.team) return
    for (const change of changes.files || []) {
      if (change.source==='directory') continue
      for (const path of [change.path,change.to]) {
        if (!path) continue
        const key=editKey(job.body,path)
        if (job.edits.has(key)) continue
        job.edits.set(key,path)
        for (const other of this.#active.values()) {
          if (other===job || !other.team || other.team.key!==job.team.key || other.team.host!==job.team.host) continue
          if (!other.edits.has(key)) continue
          for (const [a,b] of [[job,other],[other,job]]) {
            const warning=displayText('与「'+b.team.name+'」同时修改了 '+a.edits.get(key),260)
            if (a.conflicts.has(warning)) continue
            a.conflicts.add(warning)
            a.publish({type:'warning',message:warning})
          }
        }
      }
    }
  }

  hasAssignment(profile,hash) {
    return [...this.#active.values()].some(j=>j.body.profile===profile && j.team?.hash===hash)
  }

  status(profile,id) {
    const job=this.#active.get(id)
    if (!job || job.body.profile!==profile) return
    const stats=job.usage?.stats || job.ready?.stats
    return {runId:job.runId,mode:job.body.mode,waiting:job.pending.size>0,goal:job.wait?.goal || job.goal?.status(),progress:teamProgress(job),
      conflicts:[...job.conflicts],clock:job.clock.view(job.policy?.stallMinutes),
      since:job.since,activity:job.progress?.status,assignment:job.team?.assignment,stats,stopping:job.controller.signal.aborted}
  }

  list(body) {
    fields(body,['profile'])
    check(profileName(body.profile))
    return [...this.#active.values()].filter(j=>j.body.profile===body.profile).map(j=>j.summary())
  }
  find(body) {
    chatId(body.id)
    chatId(body.runId)
    const job = this.#active.get(body.id)
    check(job && job.runId === body.runId && job.body.profile === body.profile,
      '任务已结束。请重新打开对话查看最新结果。',409,'ended')
    return job
  }
  async watch(body,signal,send) {
    fields(body,['id','runId','profile','recent'])
    check(body.recent===undefined || Number.isSafeInteger(body.recent) && body.recent>0 && body.recent<=100)
    const job = this.find(body)
    const prompt = job.body
    if (job.body.revision && !job.started) await Promise.race([job.runStarted.promise,job.finished])
    this.find(body)
    const page={recent:body.recent}
    const wait=job.wait
    const prior = await this.desk.prior(body.id,page,wait && body.profile).catch(()=>[])
    this.find(body)
    if (job.body !== prompt || job.wait!==wait) return this.watch(body,signal,send)
    job.replay(send,prior,page)
    job.attach(send,signal)
    await job.finished
  }
  async control(body) {
    fields(body,['id','runId','profile','action','text','images','requestId','answers','itemId'])
    const job = this.find(body)
    const {action,text,images} = body
    if (images!==undefined) {
      check(action==='queue' || action==='steer')
      validateImages(images)
    }
    if (action === 'stop') {
      job.controller.abort()
      return {ok:true}
    }
    check(!job.controller.signal.aborted && job.policy,'任务正在连接或停止。',409)
    if (action === 'answer') {
      await this.desk.follow(body.id,action,body)
    } else if (action === 'remove') {
      const i = job.queue.findIndex(item=>item.id===body.itemId)
      check(i>=0,'这条消息已经出队。',409)
      job.queue.splice(i,1)
      job.publish({type:'queue',queue:job.queue})
      if (job.wait) this.wake()
    } else {
      check(typeof text==='string' && text.trim() && text.length<=job.policy.promptLimit,'请输入有效的补充消息。')
      if (action === 'queue' || (action==='steer' && (job.wait || job.analyzing))) {
        check(!job.team?.coordinator && !job.team?.worker,'自主调度期间请使用立即补充，避免把后续任务纳入本次授权。',409)
        check(job.queue.length < 10,'最多可排队 10 条消息。')
        check(job.queue.reduce((n,m)=>n+(m.images?.length || 0),images?.length || 0)<=limits.images,'排队中的图片最多 4 张。')
        job.queue.push({id:randomUUID(),text,images})
        job.publish({type:'queue',queue:job.queue})
        if (job.wait) this.wake()
      } else {
        check(action === 'steer')
        check(!job.steering,'上一条补充仍在发送。',409)
        check(job.imageCount+(images?.length || 0)<=limits.images,'本轮图片已达上限，请排队发送。')
        const current = job.body
        job.steering=true
        try {
          await this.desk.follow(body.id,action,body)
          check(current===job.body && !job.terminal,'本轮已结束，无法确认补充是否保存，请先核对对话记录。',409)
          job.publish({type:'steered',text,images,offset:job.text.length})
        } finally { job.steering=false }
      }
    }
    return {ok:true}
  }
  async start(body,signal,send,team=null) {
    validateChat(body,256000)
    check(profileName(body.profile))
    check(!this.#active.has(body.id),'此对话已有进行中的任务，请刷新查看。',409,'running')
    check(this.available>0,'已达到本机同时运行的任务上限（'+this.desk.maxTasks+' 个），可在偏好设置中调整。',429)
    const job = new Job(body,team)
    job.since = Date.now()
    const done = Promise.withResolvers()
    job.finished = done.promise
    this.#active.set(body.id,job)
    const coordinator=team?.coordinator
    if (coordinator) job.controller.signal.addEventListener('abort',()=>coordinator.stop(),{once:true})
    job.attach(send,signal)
    try {
      while (true) {
        let end
        await this.desk.ask(job.body,job.controller.signal,event=>{
          if (event.type==='done' || event.type==='error') end = event
          else {
            if (event.type==='changes') this.#observeWrites(job,event.changes)
            job.publish(event)
          }
        },policy=>{
          job.policy = policy
          if (!policy.background && !job.listeners.size) job.controller.abort()
        },job.goal,team,job.steers,()=>({
          queued:job.queue.length>0,text:job.text,files:job.changes?.files,steps:job.steps
        }))
        check(end,'任务连接已关闭。',409)
        if (end.type==='error') {
          job.publish({...end,...job.remaining()})
          break
        }
        // A goal may span many CLI threads. Ordinary requests retain the single
        // follow-up guard. Only an explicit Web request can create a goal.
        const state=job.goal && end.stats.goal.state
        const waiting=state==='wait' || state==='input'
        if (waiting && !job.queue.length && end.stored && !end.interrupted && !job.controller.signal.aborted) {
          await this.#waitForGoal(job,end)
          if (job.controller.signal.aborted) {
            end={...end,interrupted:true,stats:{...end.stats,goal:job.goal.status('stopped')}}
          }
        }
        const continuing = waiting || ['continue','review','suggestion','handoff'].includes(state)
        const automatic = !job.queue.length && (continuing || (end.continueTask && !job.automatic))
        if (end.stats?.goal?.state==='error' || (!job.queue.length && !automatic) || end.interrupted || !end.stored || job.controller.signal.aborted) {
          if (team?.result && !end.interrupted && end.stored) team.result(assignmentResult(job,end))
          job.publish({...end,...job.remaining()})
          break
        }
        const review=coordinator?.unread.filter(e=>!e.reminded)
        if (review?.length) {
          job.publish({type:'activity',status:'等待成员完成，随后核对成果…'})
          await coordinator.join(job.controller.signal)
          for (const e of review) e.reminded=true
        }
        if (!continuing) job.goal=null
        if (job.goal) job.goal.step=automatic ? (end.stats.goal.retry?'retry':state) : undefined
        const queued = automatic ? null : job.queue.shift()
        const text = job.goal?.step ? job.goal.next()+(review?.length?' 请调用 team_wait 取得成员的实际结果，复核后再结束。':'') : automatic
          ? '【网页自动交接】请核对工作区和交接摘要，继续本次尚未完成的工作，避免重复执行已完成的操作。'
          : queued.text
        if (!automatic) job.goal?.update(text)
        const goalHandoff = state==='handoff' || (continuing && state!=='review' && prepareDue(job.policy,end.stats))
        job.automatic = automatic
        job.body = {...job.body,retryAnalysis:undefined,prompt:text,images:queued?.images,revision:end.revision,route:job.ready.route,
          goalLimit:job.goal?.limit,goalPersistent:job.goal?.persistent || undefined,handoff:!!(goalHandoff || end.continueTask)}
        if (team) job.previousSteps=job.previousSteps.concat(job.steps.filter(Boolean).map(e=>e.step)).slice(-500)
        job.reset()
        job.publish({type:'next',end,prompt:text,images:job.body.images,queue:job.queue,goal:job.goal?.status(),goalStep:job.goal?.step})
      }
    } catch (error) {
      if (!job.status && job.body===body && !job.controller.signal.aborted) throw error
      job.publish({type:'error',message:publicError(error),
        code:job.controller.signal.aborted?'interrupted':error instanceof WebError ? error.code : undefined,
        ...job.remaining()})
    } finally {
      if (coordinator) {
        coordinator.stop()
        await Promise.all([...coordinator.assignments.values()].map(e=>e.done.promise))
      }
      if (job.terminal) {
        this.remember(taskRow(job,job.terminal))
        if (team) team.reported=true
      }
      if (team) team.conflicts=[...job.conflicts]
      this.#active.delete(body.id)
      done.resolve()
      job.listeners.clear()
      this.wake()
    }
  }
  active(id) { return this.#active.has(id) }
  close() {
    for (const job of this.#active.values()) job.controller.abort()
    return Promise.all([...this.#active.values()].map(job=>job.finished))
  }
}

function editKey(body,path) {
  if (/^(?:~)?\//.test(path)) return path
  const group=/^\[(\d+)\] [^/]+\/(.+)$/.exec(path)
  const ids=[body.projectId,...(body.additionalProjectIds||[])]
  return (group?ids[Number(group[1])-1]:ids[0])+'/'+(group?.[2] || path)
}
