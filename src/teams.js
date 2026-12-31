import { createHash, randomUUID } from 'node:crypto'
import { profileStamp } from './credentials.js'
import { displayText } from './details.js'
import { conversationRoute } from './history.js'
import { shouldRotate } from './policy.js'
import { readTeam, readThread, writeTeam } from './threads.js'
import { chatId, check, fields, publicError, validateChat } from './validation.js'
import { Coordinator } from './team-tools.js'
import { isElevatedMode } from '../public/rules.js'

const teamKey=ctx=>ctx.profile+':'+ctx.key
const scope = ['profile','key','signature']
const digest = text => createHash('sha256').update(text.normalize().replace(/\s+/g,' ').trim().toLowerCase()).digest('hex')
const roots = (member,ctx) => member.root ? [member.root] : ctx.dirs
const matches = (record,dirs) => record?.project?.id===dirs[0] &&
  (record.additional || []).join()===dirs.slice(1).join()
const changed='团队或目录已变化，请刷新后再操作。'

function memberInfo(value,ctx) {
  const {name,brief,root}=value
  chatId(value.id)
  check(typeof name==='string' && name.trim() && name.length<=48 && !/[\x00-\x1f]/.test(name),'请输入有效的成员名称。')
  check(typeof brief==='string' && brief.length<=2000 && !brief.includes('\0'),'职责最多 2000 字符。')
  check(root==='' || ctx.dirs.includes(root),'只能选择这个项目已确认的目录。')
  return {id:value.id,name:name.trim(),brief:brief.trim(),root}
}

async function roster(ctx) {
  const saved=await readTeam(ctx.home,ctx.key)
  if (!saved || saved.signature!==ctx.signature) return {signature:ctx.signature,version:'',members:[],lead:null}
  chatId(saved.version)
  const members=saved.members.map(item=>({...memberInfo(item,ctx),attached:!!item.attached}))
  check(new Set(members.map(m=>m.id)).size===members.length && (!members.length || members.some(m=>m.id===saved.lead)),changed,409)
  return {signature:ctx.signature,version:saved.version,members,lead:saved.lead}
}

async function persist(ctx,team) {
  team.version=randomUUID()
  await writeTeam(ctx.home,ctx.key,team)
}

// Only membership and responsibilities persist. Actual work uses the normal
// Web chat IDs, native history, approval flow and goal/stop semantics.
export class Teams {
  #waiting=new Map()
  #outcomes=new Map()
  #paused=new Set()
  #runs=new Map()
  #returning=new Map()
  #writing=new Set()
  #closed=false
  #draining=false
  #again=false

  constructor(desk,jobs) {
    this.desk=desk
    this.jobs=jobs
    jobs.slotReleased=()=>this.wake()
  }

  reserved(id) { return this.#waiting.has(id) }

  #available({profile,policy},resuming=false) {
    if (!resuming && this.#paused.has(profile)) return 0
    const remaining=policy.teamLimit ? policy.teamLimit-this.jobs.occupied(profile) : Infinity
    return Math.max(0,Math.min(this.jobs.available,remaining))
  }

  #checkEntries(entries) {
    for (const {body:{profile,id},hash,ctx} of entries) {
      check(!this.reserved(id) && !this.jobs.active(id),'成员已有任务，请勿重复派发。',409)
      if (ctx.policy.teamGuard) check(!this.jobs.hasAssignment(profile,hash) &&
        ![...this.#waiting.values()].some(e=>e.ctx.profile===profile && e.hash===hash),'该任务已在执行或排队。',409)
    }
  }

  async #context(body) {
    const ctx=await this.desk.teamContext(body.profile,body.key)
    ctx.signature=ctx.dirs.join()
    check(ctx.signature===body.signature,changed,409)
    return ctx
  }

  async #change(body,callback) {
    const ctx=await this.#context(body)
    const lock=teamKey(ctx)
    check(!this.#writing.has(lock),changed,409)
    this.#writing.add(lock)
    try {
      const team=await roster(ctx)
      check(body.version===team.version,changed,409)
      return await callback(ctx,team)
    } finally { this.#writing.delete(lock) }
  }

  async #snapshot(ctx,team) {
    const {home,profile,policy}=ctx
    const members=await Promise.all(team.members.map(async member=>{
      const {id}=member
      const record=await readThread(home,id)
      const unavailable=record ? !!record.archived || !matches(record,roots(member,ctx)) : !!member.attached
      if (unavailable) return {...member,state:'missing'}
      const active=this.jobs.status(profile,id)
      const queued=this.#waiting.get(id)
      const pending=queued?.ctx.profile===profile ? queued : null
      const result=this.#outcomes.get(profile+':'+id)
      const outcome=result && result.at>=(record?.updated || 0) ? result : null
      const state=active ? active.stopping?'stopping':active.waiting?'approval':'running'
        : pending?'queued':outcome?.state || (record?.starting?'interrupted':record?'done':'idle')
      const stats=active?.stats || record?.stats
      // A pre-upgrade failed thread may have reached the local threshold
      // without a parsed provider reason. Never infer a provider verdict.
      const nextHandoff=!active && !pending && stats?.goal?.state==='error' && policy.auto &&
        !!(stats.sessionLimit || stats.compactionUnsupported || shouldRotate(policy,stats.nativeCalls))
      return {...member,state,revision:record?.revision ?? 0,stored:!!record,updated:record?.updated,
        assignment:active?.assignment || pending?.assignment,progress:active?.progress || outcome?.progress,
        needsHandoff:!!record?.threadId && !record.teamTools,
        stats,nextHandoff,goal:active?.goal,runId:active?.runId || pending?.body.runId,
        status:active?.activity || (!active && !pending ? outcome?.message : undefined)}
    }))
    return {...team,members,coordination:this.#runs.get(teamKey(ctx))?.summary(),limit:Math.min(policy.teamLimit || Infinity,this.desk.maxTasks),
      profileLimit:policy.teamLimit,globalLimit:this.desk.maxTasks,
      available:this.#available(ctx),
      guard:policy.teamGuard,paused:this.#paused.has(profile),workspaceOnly:policy.workspaceOnly,
      background:policy.background,policyVersion:ctx.version}
  }

  async manage(body,signal) {
    const {profile,action,id}=body
    if (action==='load') {
      fields(body,[...scope,'action'])
      const ctx=await this.#context(body)
      return this.#snapshot(ctx,await roster(ctx))
    }
    const base=[...scope,'action','version']
    fields(body,action==='save' ? [...base,'id','attach','name','brief','root','lead']
      : action==='stop' ? [...base,'id','runId'] : action==='resume' ? base : [...base,'id'])
    return this.#change(body,async(ctx,team)=>{
      const member=team.members.find(m=>m.id===id)
      const run=this.#runs.get(teamKey(ctx))
      if (action==='pauseLead' || action==='resumeLead') {
        check(run && run.lead===id,'本次统筹任务已结束。',409)
        run.paused=action==='pauseLead'
        if (!run.paused) this.wake()
      } else if (action==='save') {
        check(!run,'请在自主调度结束后调整成员。',409)
        check(!id || member,changed,409)
        check(!body.attach || !id)
        const next=memberInfo({...body,id:id || body.attach || randomUUID()},ctx)
        check(!team.members.some(m=>m!==member && (m.id===next.id || m.name===next.name)),'该成员名称或对话已经存在。')
        check(!member || member.root===next.root,'已绑定的工作目录不可更换。')
        if (body.attach) {
          const record=await readThread(ctx.home,next.id)
          check(record?.threadId && !record.archived && matches(record,roots(next,ctx)),'只能绑定本配置、相同工作目录的工具对话。')
          next.attached=true
        }
        if (member) {
          check(!this.reserved(id) && !this.jobs.active(id),'请先等待该成员的任务结束。',409)
          Object.assign(member,next)
        } else team.members.push(next)
        if (!team.lead || body.lead===true) team.lead=next.id
        await persist(ctx,team)
      } else if (action==='resume') {
        this.#paused.delete(profile)
        this.wake()
      } else {
        check(member,changed,409)
        if (action==='remove') {
          check(!run,'请在自主调度结束后调整成员。',409)
          check(!this.reserved(id) && !this.jobs.active(id),'请先等待该成员的任务结束。',409)
          team.members=team.members.filter(m=>m!==member)
          if (team.lead===id) team.lead=team.members[0]?.id || null
          await persist(ctx,team)
        } else if (action==='stop') {
          const pending=this.#waiting.get(id)
          if (pending) {
            check(pending.body.runId===body.runId && pending.ctx.profile===profile,changed,409)
            this.#finish(pending,'stopped','已取消排队。')
          } else await this.jobs.control({id,profile,runId:body.runId,action:'stop'})
        } else if (action==='result') {
          const record=await readThread(ctx.home,id)
          check(record && matches(record,roots(member,ctx)) && !record.archived && !record.starting,'该对话暂无可汇总的结果。',409)
          return this.desk.history('teamResult',{profile,id},signal,i=>this.jobs.active(i)||this.reserved(i))
        } else check(false,'不支持的团队操作。')
      }
      return this.#snapshot(ctx,team)
    })
  }

  async #record(ctx,m,revision,route) {
    const dirs=roots(m,ctx)
    const record=await readThread(ctx.home,m.id)
    check(record ? !record.archived && !record.starting && matches(record,dirs) : !m.attached,'请先打开原对话检查状态。',409)
    check(revision===(record?.revision ?? 0),'成员对话已更新，请刷新后重新确认。',409)
    const expected=conversationRoute(ctx.profile,{route},dirs[0])
    check(!record || record.route===expected,'服务商连接已变化，不能向其他连接发送历史。',409)
    return {dirs,expected}
  }

  async #entry(ctx,m,{revision,text},{mode,route,goalLimit,stamp,emit},owner) {
    check(typeof text==='string' && text.trim(),'请填写任务。')
    if (ctx.policy.teamGuard) {
      check(!displayText([m.name,m.brief,text].join('\n'),Infinity).includes('[已隐藏]'),'任务中可能包含凭证，请移除后再派发。')
    }
    const {dirs,expected}=await this.#record(ctx,m,revision,route)
    const prompt=['【项目协作 · '+m.name+'】',m.brief && '职责和范围：'+m.brief,
      owner && '本项由项目统筹分配，仅在用户已授权范围内执行。遇到需要决策或权限的问题请如实报告，不自行转派。',
      '只处理本次分工，保留其他成员的改动。完成后说明结果、改动、验证依据及待解决问题。',text.trim()].filter(Boolean).join('\n')
    const body={id:m.id,profile:ctx.profile,mode,route:expected,revision,runId:randomUUID(),goalLimit,
      ...(isElevatedMode(mode) && {[mode+'Route']:route}),model:'',effort:'',prompt,
      projectId:dirs[0],additionalProjectIds:dirs.slice(1)}
    validateChat(body,ctx.policy.promptLimit)
    return {ctx,body,hash:digest(text),stamp,emit,owner,name:m.name,assignment:displayText(text,220),
      done:Promise.withResolvers(),client:new AbortController()}
  }

  async #coordinate(ctx,team,options,config) {
    fields(options,['members','memberGoalLimit','assignmentLimit'])
    const {members,memberGoalLimit,assignmentLimit}=options
    check(Array.isArray(members) && members.length,'请至少授权一位成员。')
    check([memberGoalLimit,assignmentLimit].every(n=>Number.isInteger(n) && n>=1 && n<=100),'续做和派发上限应为 1 到 100 次。')
    const seen=new Set([team.lead])
    const allowed=[]
    for (const item of members) {
      fields(item,['id','revision'])
      const m=team.members.find(x=>x.id===item.id)
      check(m && !seen.has(m.id) && !this.reserved(m.id) && !this.jobs.active(m.id),'只能授权不同的空闲成员。')
      seen.add(m.id)
      await this.#record(ctx,m,item.revision,config.route)
      if (ctx.policy.teamGuard) check(!displayText(m.name+'\n'+m.brief,Infinity).includes('[已隐藏]'),'成员职责可能包含凭证。')
      allowed.push({...m,revision:item.revision,scope:m.root?'项目目录 '+(ctx.dirs.indexOf(m.root)+1):'全部项目目录'})
    }
    const validate=async signal=>{
      const now=await this.#context(ctx)
      const saved=await roster(now)
      signal.throwIfAborted()
      check(this.#runs.get(teamKey(ctx))===owner && !owner.closed && !this.#closed &&
        now.version===ctx.version && saved.version===team.version && await profileStamp(ctx.home)===config.stamp,changed,409)
      check(!owner.paused && !this.#paused.has(ctx.profile),'已暂停派发，请等待用户处理。',409)
    }
    const owner=new Coordinator({
      members:allowed,memberGoalLimit,assignmentLimit,
      status:e=>this.jobs.status(ctx.profile,e.body.id),
      release:()=>this.wake(),
      acquire:()=>{
        const ready=Promise.withResolvers()
        this.#returning.set(owner,{ctx,ready})
        this.wake()
        return ready.promise
      },
      dispatch:async(m,text,signal)=>{
        const last=owner.assignments.get(m.name)
        const revision=last?.revision ?? m.revision
        const entry=await this.#entry(ctx,m,{revision,text},{...config,goalLimit:memberGoalLimit},owner)
        await validate(signal)
        signal.throwIfAborted()
        check(!owner.hashes.has(entry.hash),'同一任务已派发，请先核对成果。')
        this.#checkEntries([entry])
        this.#waiting.set(m.id,entry)
        config.emit({type:'assigned',id:m.id})
        this.wake()
        return entry
      },
      message:async(e,text,signal)=>{
        check(typeof text==='string' && text.trim() && (!ctx.policy.teamGuard || !displayText(text,Infinity).includes('[已隐藏]')),'补充无效或可能包含凭证。')
        await validate(signal)
        signal.throwIfAborted()
        const live=this.jobs.status(ctx.profile,e.body.id)
        check(live && live.runId===e.body.runId && !live.waiting,'任务尚未开始、已结束或正在等待用户，请勿代答。')
        return this.jobs.control({profile:ctx.profile,id:e.body.id,runId:e.body.runId,action:'steer',text:'【统筹补充】'+text})
      },
      cancel:e=>{
        if (this.#waiting.get(e.body.id)===e) this.#finish(e,'stopped','统筹已停止。')
        else this.jobs.control({profile:ctx.profile,id:e.body.id,runId:e.body.runId,action:'stop'}).catch(()=>{})
      }
    })
    owner.lead=team.lead
    return owner
  }

  async run(input,signal,emit) {
    fields(input,[...scope,'version','policyVersion','items','mode','route','goalLimit','auto'])
    const {profile,items,mode,route,goalLimit}=input
    check(Array.isArray(items) && items.length && ['workspace','ask','enhanced','full'].includes(mode))
    check(typeof route==='string' && /^[a-f0-9]{64}$/.test(route),'请先核对服务商。')
    const batch=await this.#change(input,async(ctx,team)=>{
      const {policy}=ctx
      check(!this.#runs.has(teamKey(ctx)),'已有统筹任务正在运行。',409)
      check(ctx.version===input.policyVersion,changed,409)
      check(!policy.workspaceOnly || mode==='workspace','当前配置仅允许工作区模式。')
      check(!this.#paused.has(profile),'此配置的团队派发已暂停，请核对失败原因。',409)
      const stamp=await profileStamp(ctx.home)
      const entries=[],seen=new Set(),tasks=new Set()
      for (const item of items) {
        fields(item,['id','revision','text'])
        const m=team.members.find(member=>member.id===item.id)
        check(m && !seen.has(m.id),'请选择不同成员并填写任务。')
        seen.add(m.id)
        const entry=await this.#entry(ctx,m,item,{mode,route,goalLimit,stamp,emit})
        if (policy.teamGuard) check(!tasks.has(entry.hash),'请给成员分配不同任务，重复工作请在原对话中继续。')
        tasks.add(entry.hash)
        entries.push(entry)
      }
      if (input.auto!==undefined) {
        check(entries.length===1 && entries[0].body.id===team.lead && goalLimit,'自主调度仅允许用目标模式启动统筹。')
        const lead=entries[0]
        lead.coordinator=await this.#coordinate(ctx,team,input.auto,{mode,route,stamp,emit})
      }
      check(!signal.aborted && !this.#closed,'已取消。')
      this.#checkEntries(entries)
      // Consume this revision exactly once, including when the client never
      // receives the acknowledgement. Never replay a partially accepted batch.
      await persist(ctx,team)
      check(!signal.aborted && !this.#closed,'已取消。')
      // A different project can reference the same chat or concurrently
      // submit an identical assignment while this roster is being written.
      this.#checkEntries(entries)
      if (entries[0].coordinator) this.#runs.set(teamKey(ctx),entries[0].coordinator)
      for (const entry of entries) this.#waiting.set(entry.body.id,entry)
      emit({type:'accepted',version:team.version})
      return entries
    })
    const disconnect=()=>{
      for (const e of batch) {
        if (e.ctx.policy.background) continue
        if (this.#waiting.get(e.body.id)===e) this.#finish(e,'stopped','已取消排队。')
        else e.client.abort()
      }
    }
    signal.addEventListener('abort',disconnect,{once:true})
    if (signal.aborted) disconnect()
    this.wake()
    try { await Promise.all(batch.map(e=>e.done.promise)) }
    finally { signal.removeEventListener('abort',disconnect) }
  }

  #finish(entry,state,message) {
    const {body:{profile,id},emit,done}=entry
    if (entry.coordinator) {
      entry.coordinator.stop()
      this.#runs.delete(teamKey(entry.ctx))
      this.#returning.delete(entry.coordinator)
    }
    this.#waiting.delete(id)
    entry.outcome={state,message}
    if (this.#outcomes.size>=512) this.#outcomes.delete(this.#outcomes.keys().next().value)
    this.#outcomes.set(profile+':'+id,{state,message,progress:entry.result?.progress,at:Date.now()})
    emit({type:'finished',id,state,message})
    done.resolve()
  }

  wake() {
    if (this.#closed || (!this.#waiting.size && !this.#returning.size)) return
    if (this.#draining) { this.#again=true; return }
    this.#draining=true
    setImmediate(()=>this.#drain().finally(()=>{
      this.#draining=false
      if (this.#again) { this.#again=false; this.wake() }
    }))
  }

  async #drain() {
    // Reacquire the execution slot before returning a tool result to the CLI.
    for (const [owner,{ctx,ready}] of this.#returning) {
      if (owner.closed) { this.#returning.delete(owner); continue }
      if (!this.#available(ctx,true)) continue
      owner.waiting=false
      this.#returning.delete(owner)
      ready.resolve()
    }
    for (const entry of this.#waiting.values()) {
      if (this.#closed || this.jobs.available<=0) break
      const {ctx,body,hash,client,emit}=entry
      const {id,profile}=body
      if (!this.#available(ctx) || entry.owner?.paused) continue
      try {
        const now=await this.#context(ctx)
        check(now.version===ctx.version,changed,409)
        if (this.#waiting.get(id)!==entry || this.#closed) continue
        if (!this.#available(ctx) || entry.owner?.paused) continue
        this.#waiting.delete(id)
        this.#outcomes.delete(profile+':'+id)
        let terminal
        const started=this.jobs.start(body,client.signal,event=>{
          if (event.type==='done' || event.type==='error') terminal=event
          if (event.type==='done') entry.revision=event.revision
          if (event.type==='approval') emit({type:'attention',id})
        },{key:ctx.key,hash,version:ctx.version,stamp:entry.stamp,name:entry.name,assignment:entry.assignment,
          coordinator:entry.coordinator,worker:entry.owner ? entry : null})
        emit({type:'running',id})
        started.then(()=>{
          if (terminal?.type==='error' && terminal.code!=='interrupted') this.#fail(entry,terminal.message)
          else if (terminal?.stored===false) this.#fail(entry,'对话记录未能保存，请核对任务。')
          else this.#finish(entry,terminal?.interrupted || terminal?.code==='interrupted' || !terminal ? 'stopped':'done')
        },error=>this.#fail(entry,publicError(error)))
      } catch (error) {
        if (this.#waiting.get(id)===entry) this.#fail(entry,publicError(error))
      }
    }
  }

  #fail(entry,message) {
    if (entry.ctx.policy.teamGuard || /过于频繁|用量已达上限/.test(message)) this.#paused.add(entry.ctx.profile)
    this.#finish(entry,'failed',message)
  }

  close() {
    this.#closed=true
    for (const run of this.#runs.values()) run.stop()
    for (const entry of this.#waiting.values()) this.#finish(entry,'stopped','服务已停止。')
  }
}
