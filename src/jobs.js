import { randomUUID } from 'node:crypto'
import { Goal } from './goal.js'
import { assignmentResult, teamProgress } from './team-tools.js'
import { validateChat, validateImages, check, chatId, fields, profileName, publicError, WebError } from './validation.js'
import { limits } from '../public/rules.js'

// A job owns the CLI run. HTTP streams subscribe to a bounded projection of the
// latest turn, never to raw RPC events. Reconnecting must not resubmit a task.
class Job {
  constructor(body,team) {
    this.body = body
    this.team = team
    this.previousSteps=[]
    this.runId = body.runId || randomUUID()
    this.controller = new AbortController()
    this.listeners = new Set()
    this.queue = []
    this.automatic = false
    this.goal = body.goalLimit ? new Goal(body.prompt,body.goalLimit) : null
    this.reset()
  }
  reset() {
    this.runStarted = Promise.withResolvers()
    this.pending = new Map()
    this.steps = []
    this.changes = null
    this.text = ''
    this.steers = []
    this.images = this.body.images || []
    this.started = this.compacted = false
    this.status = this.ready = this.progress = this.usage = null
  }
  publish(event) {
    switch (event.type) {
      case 'status': this.status = event = {...event,runId:this.runId}; break
      case 'ready': this.ready = event; break
      case 'started': this.started = true; this.runStarted.resolve(); break
      case 'delta': this.text += event.text; this.progress = null; break
      case 'replace': this.text = event.text; this.progress = null; break
      case 'step': this.steps[event.index] = event; break
      case 'changes': this.changes = event; break
      case 'compacted': this.compacted = true; break
      case 'activity': this.progress = event; break
      case 'usage': this.usage = event; break
      case 'approval': this.pending.set(event.requestId,event); break
      case 'resolved': this.pending.delete(event.requestId); break
      case 'steered':
        this.steers.push(event.text)
        if (event.images) this.images = this.images.concat(event.images)
        this.goal?.update(event.text)
        break
    }
    for (const send of this.listeners) send(event)
  }
  summary() {
    const {profile,id,prompt,model,effort,mode,revision,route} = this.body
    return {id,profile,model,effort,revision,route,mode,runId:this.runId,
      ...(this.team && {teamKey:this.team.key,waiting:this.pending.size>0,
        teamRole:this.team.coordinator?'lead':this.team.worker?'member':undefined}),
      name:this.team?.name || (this.goal?.objective ?? prompt).trim().slice(0,55),project:this.ready?.project,updated:this.since,
      goal:this.goal?.status(),goalStep:this.goal?.step}
  }
  remaining() {
    const images=this.queue.flatMap(item=>item.images || [])
    return {unsent:this.queue.map(item=>item.text),unsentImages:images.length ? images : undefined}
  }
  replay(send, prior) {
    send({type:'snapshot',...this.summary(),prompt:this.body.prompt,images:this.images,prior,steers:this.steers,queue:this.queue})
    for (const e of [this.status,this.ready,this.started && {type:'started'},...this.steps,this.changes,
      {type:'replace',text:this.text},this.usage,this.compacted && {type:'compacted'},this.progress,...this.pending.values()]) if (e) send(e)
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
  constructor(desk) { this.desk = desk }

  occupied(profile) {
    let count=0
    for (const job of this.#active.values()) {
      if ((!profile || job.body.profile===profile) && !job.team?.coordinator?.waiting) count++
    }
    return count
  }

  get available() { return this.desk.maxTasks-this.occupied() }

  hasAssignment(profile,hash) {
    return [...this.#active.values()].some(j=>j.body.profile===profile && j.team?.hash===hash)
  }

  status(profile,id) {
    const job=this.#active.get(id)
    if (!job || job.body.profile!==profile) return
    const stats=job.usage?.stats || job.ready?.stats
    return {runId:job.runId,mode:job.body.mode,waiting:job.pending.size>0,goal:job.goal?.status(),progress:teamProgress(job),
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
    fields(body,['id','runId','profile'])
    const job = this.find(body)
    const prompt = job.body
    if (job.body.revision && !job.started) await Promise.race([job.runStarted.promise,job.finished])
    this.find(body)
    const prior = await this.desk.prior(body.id).catch(()=>[])
    this.find(body)
    if (job.body !== prompt) return this.watch(body,signal,send)
    job.replay(send,prior)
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
    } else {
      check(typeof text==='string' && text.trim() && text.length<=job.policy.promptLimit,'请输入有效的补充消息。')
      if (action === 'queue') {
        check(!job.team?.coordinator && !job.team?.worker,'自主调度期间请使用立即补充，避免把后续任务纳入本次授权。',409)
        check(job.queue.length < 10,'最多可排队 10 条消息。')
        check(job.queue.reduce((n,m)=>n+(m.images?.length || 0),images?.length || 0)<=limits.images,'排队中的图片最多 4 张。')
        job.queue.push({id:randomUUID(),text,images})
        job.publish({type:'queue',queue:job.queue})
      } else {
        check(action === 'steer')
        check(!job.steering,'上一条补充仍在发送。',409)
        check(job.images.length+(images?.length || 0)<=limits.images,'本轮图片已达上限，请排队发送。')
        const current = job.body
        job.steering=true
        try {
          await this.desk.follow(body.id,action,body)
          if (current === job.body) job.publish({type:'steered',text,images})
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
          if (event.type === 'done') end = event
          else job.publish(event)
        },policy=>{
          job.policy = policy
          if (!policy.background && !job.listeners.size) job.controller.abort()
        },job.goal,team)
        check(end,'任务连接已关闭。',409)
        // A goal may span many CLI threads. Ordinary requests retain the single
        // follow-up guard. Only an explicit Web request can create a goal.
        const state=job.goal && end.stats.goal.state
        const continuing = ['continue','review','handoff'].includes(state)
        const automatic = !job.queue.length && (continuing || (end.continueTask && !job.automatic))
        if ((!job.queue.length && !automatic) || end.interrupted || !end.stored || job.controller.signal.aborted) {
          if (team?.worker && !end.interrupted && end.stored) team.worker.result=assignmentResult(job,end)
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
        if (job.goal) job.goal.step=automatic ? state : undefined
        const queued = automatic ? null : job.queue.shift()
        const text = job.goal?.step ? job.goal.next()+(review?.length?' 请调用 team_wait 取得成员的实际结果，复核后再结束。':'') : automatic
          ? '【网页自动交接】请核对工作区和交接摘要，继续本次尚未完成的工作，避免重复执行已完成的操作。'
          : queued.text
        if (!automatic) job.goal?.update(text)
        const goalHandoff = state==='handoff' || (state==='continue' && job.policy.auto && end.stats.calls>=job.policy.prepare)
        job.automatic = automatic
        job.body = {...job.body,prompt:text,images:queued?.images,revision:end.revision,route:job.ready.route,
          goalLimit:job.goal?.limit,handoff:!!(goalHandoff || end.continueTask)}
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
      this.#active.delete(body.id)
      done.resolve()
      job.listeners.clear()
      this.slotReleased?.()
    }
  }
  active(id) { return this.#active.has(id) }
  close() {
    for (const job of this.#active.values()) job.controller.abort()
    return Promise.all([...this.#active.values()].map(job=>job.finished))
  }
}
