import { createHash, randomUUID } from 'node:crypto'
import { profileStamp } from './credentials.js'
import { displayText } from './details.js'
import { conversationRoute } from './history.js'
import { shouldRotate } from './policy.js'
import { readTeam, readThread, writeTeam } from './threads.js'
import { chatId, check, fields, publicError, validateChat } from './validation.js'
import { Coordinator } from './team-tools.js'
import { Throttle } from './tasks.js'
import { linkBatch, prerequisiteState } from './team-flow.js'
import { isElevatedMode, modelName, effortText, profileName } from '../public/rules.js'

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
  if (value.tree) chatId(value.tree)
  check(value.tree ? /^[a-f0-9]{64}$/.test(root) : root==='' || ctx.dirs.includes(root),'只能选择这个项目已确认的目录。')
  const {model='',effort='',profile=ctx.profile}=value
  check(profileName(profile) && (model==='' || modelName(model)) && (effort==='' || Object.hasOwn(effortText,effort)),'成员的配置、模型或推理强度无效。')
  return {id:value.id,name:name.trim(),brief:brief.trim(),root,tree:value.tree || undefined,profile,model,effort}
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
  #notes=new Map()
  #returning=new Map()
  #writing=new Set()
  #throttle=new Throttle()
  #closed=false
  #draining=false
  #again=false

  constructor(desk,jobs) {
    this.desk=desk
    this.jobs=jobs
    jobs.slotReleased=()=>this.wake()
  }

  dashboard() {
    return {paused:[...this.#paused],queue:[...this.#waiting.values()].map(e=>({
      id:e.body.id,profile:e.body.profile,runId:e.body.runId,host:e.host,teamKey:e.ctx.key,project:e.ctx.name,
      since:e.since,name:e.name,state:'queued',activity:this.#paused.has(e.ctx.profile) || e.owner?.paused?'暂停派发':
        prerequisiteState(e).waiting?'等待 '+prerequisiteState(e).waiting:'等待执行名额'
    }))}
  }

  cancelQueued(body) {
    fields(body,['id','profile','runId'])
    const e=this.#waiting.get(body.id)
    check(e && e.body.profile===body.profile && e.body.runId===body.runId,'任务已变更。',409)
    this.#finish(e,'stopped','已取消排队。')
    return {ok:true}
  }

  reserved(id) { return this.#waiting.has(id) }

  #available({profile,policy},resuming=false) {
    if (!resuming && this.#paused.has(profile)) return 0
    const remaining=this.#throttle.limit(profile,policy,this.desk.maxTasks)-this.jobs.occupied(profile)
    const reserve=resuming?0:Math.min(this.desk.maxTasks-1,policy.teamReserve)
    return Math.max(0,Math.min(this.jobs.available-reserve,remaining))
  }

  #checkEntries(entries) {
    for (const {body:{profile,id},hash,ctx,guard} of entries) {
      check(!this.reserved(id) && !this.jobs.active(id),'成员已有任务，请勿重复派发。',409)
      if (ctx.policy.teamGuard || guard) check(!this.jobs.hasAssignment(profile,hash) &&
        ![...this.#waiting.values()].some(e=>e.ctx.profile===profile && e.hash===hash),'该任务已在执行或排队。',409)
    }
  }

  async #context(body) {
    const ctx=await this.desk.teamContext(body.profile,body.key)
    ctx.signature=ctx.dirs.join()
    check(ctx.signature===body.signature,changed,409)
    return ctx
  }

  async #target(ctx,m) {
    if (m.tree) {
      const info=await this.desk.inspect({projectId:ctx.dirs[0],action:'tree',tree:m.tree})
      check(info.id===m.root,'独立工作树已变更，请核对。',409)
      m.treePath=info.path
    }
    if (m.profile===ctx.profile) return ctx
    ctx.targets ??=new Map()
    if (!ctx.targets.has(m.profile)) ctx.targets.set(m.profile,this.#context({...ctx,profile:m.profile}))
    return ctx.targets.get(m.profile)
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
    const {profile,policy}=ctx
    const members=await Promise.all(team.members.map(async member=>{
      const {id}=member
      const target=await this.#target(ctx,member).catch(()=>null)
      if (!target) return {...member,state:'missing'}
      const record=await readThread(target.home,id)
      const unavailable=record ? !!record.archived || !matches(record,roots(member,ctx)) : !!member.attached
      if (unavailable) return {...member,state:'missing'}
      const active=this.jobs.status(member.profile,id)
      const queued=this.#waiting.get(id)
      const pending=queued?.ctx.profile===member.profile ? queued : null
      const result=this.#outcomes.get(member.profile+':'+id)
      const outcome=result && result.at>=(record?.updated || 0) ? result : null
      const state=active ? active.stopping?'stopping':active.waiting?'approval':'running'
        : pending?'queued':outcome?.state || (record?.starting?'interrupted':record?'done':'idle')
      const stats=active?.stats || record?.stats
      // A pre-upgrade failed thread may have reached the local threshold
      // without a parsed provider reason. Never infer a provider verdict.
      const nextHandoff=!active && !pending && stats?.goal?.state==='error' && target.policy.auto &&
        !!(stats.sessionLimit || stats.compactionUnsupported || shouldRotate(target.policy,stats.nativeCalls))
      return {...member,state,priority:pending?.priority,version:target.version,conflicts:active?.conflicts || outcome?.conflicts,clock:active?.clock,
        review:outcome?.review,dependsOn:pending?.dependencies?.filter(e=>!e.outcome).map(e=>e.name),revision:record?.revision ?? 0,stored:!!record,updated:record?.updated,
        assignment:active?.assignment || pending?.assignment,progress:active?.progress || outcome?.progress,
        workerHandoff:!!record?.threadId && !record.workerTools,needsHandoff:!!record?.threadId && record.teamTools!==2,
        stats,nextHandoff,goal:active?.goal,runId:active?.runId || pending?.body.runId,
        status:active?.activity || (!active && !pending ? outcome?.message : undefined)}
    }))
    return {...team,members,coordination:this.#runs.get(teamKey(ctx))?.summary(),limit:Math.min(policy.teamLimit || Infinity,this.desk.maxTasks),
      adaptiveLimit:this.#throttle.limit(profile,policy,this.desk.maxTasks),reserve:policy.teamReserve,
      profileLimit:policy.teamLimit,globalLimit:this.desk.maxTasks,
      available:this.#available(ctx),
      pausedProfiles:[...new Set(members.map(m=>m.profile).filter(p=>this.#paused.has(p)))],
      guard:policy.teamGuard,paused:this.#paused.has(profile),workspaceOnly:policy.workspaceOnly,
      background:policy.background,policyVersion:ctx.version}
  }

  async notes(body) {
    fields(body,[...scope,'text','version','source'])
    const ctx=await this.#context(body)
    const key=teamKey(ctx)+':'+ctx.signature
    const note=this.#notes.get(key) || {version:'',text:''}
    if (body.text===undefined) return note
    check(body.version===note.version,'项目资料已变化，请重新打开。',409)
    check(typeof body.text==='string' && body.text.length<=8000 && !body.text.includes('\0') &&
      !displayText(body.text,Infinity).includes('[已隐藏]'),'资料不能包含凭证，最多 8000 字符。')
    const source=body.source && (await roster(ctx)).members.find(m=>m.id===body.source)
    const next={version:randomUUID(),text:body.text.trim(),source:source?.name || '手动整理',updated:Date.now()}
    check(this.#notes.get(key)?.version===note.version || !note.version && !this.#notes.has(key),'资料已变化。',409)
    this.#notes.set(key,next)
    return next
  }

  async manage(body,signal) {
    const {profile,action,id}=body
    if (action==='load') {
      fields(body,[...scope,'action'])
      const ctx=await this.#context(body)
      return this.#snapshot(ctx,await roster(ctx))
    }
    const base=[...scope,'action','version']
    fields(body,action==='save' ? [...base,'id','attach','name','brief','root','lead','profileName','model','effort','tree']
      : action==='review' ? [...base,'id','revision','decision','note'] : ['stop','priority'].includes(action) ? [...base,'id','runId'] : action==='resume' ? [...base,'profileName'] : [...base,'id'])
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
        const next=memberInfo({...body,profile:body.profileName || member?.profile || profile,id:id || body.attach || randomUUID()},ctx)
        check(next.profile===profile || team.lead && team.lead!==id && !body.lead,'统筹须使用团队所属配置。')
        check(!member || member.profile===next.profile,'已绑定成员不可切换配置，请新建成员。')
        const target=await this.#target(ctx,next)
        check(!next.tree || !team.members.some(m=>m!==member && m.tree===next.tree),'此工作树已分配给其他成员。')
        check(!team.members.some(m=>m!==member && (m.id===next.id || m.name===next.name)),'该成员名称或对话已经存在。')
        check(!member || member.root===next.root && member.tree===next.tree,'已绑定的工作目录不可更换。')
        if (body.attach) {
          const record=await readThread(target.home,next.id)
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
        const requested=body.profileName || profile
        check(requested===profile || team.members.some(m=>m.profile===requested),changed,409)
        this.#paused.delete(requested)
        this.wake()
      } else {
        check(member,changed,409)
        if (action==='remove') {
          check(!run,'请在自主调度结束后调整成员。',409)
          check(!this.reserved(id) && !this.jobs.active(id),'请先等待该成员的任务结束。',409)
          team.members=team.members.filter(m=>m!==member)
          if (team.lead===id) {
            team.lead=team.members.find(m=>m.profile===profile)?.id || null
            check(!team.members.length || team.lead,'请先指定一位本配置成员接任统筹。')
          }
          await persist(ctx,team)
        } else if (action==='priority') {
          const pending=this.#waiting.get(id)
          check(pending && pending.ctx.key===ctx.key && pending.host===ctx.profile && pending.body.runId===body.runId,changed,409)
          pending.priority=true
          this.wake()
        } else if (action==='stop') {
          const pending=this.#waiting.get(id)
          if (pending) {
            check(pending.body.runId===body.runId && pending.ctx.profile===member.profile,changed,409)
            this.#finish(pending,'stopped','已取消排队。')
          } else await this.jobs.control({id,profile:member.profile,runId:body.runId,action:'stop'})
        } else if (action==='review') {
          const record=await readThread((await this.#target(ctx,member)).home,id)
          check(!run && !this.reserved(id) && !this.jobs.active(id) && record && !record.archived &&
            !record.starting && matches(record,roots(member,ctx)) && record.revision===body.revision,changed,409)
          const prior=this.#outcomes.get(member.profile+':'+id)
          check(!prior || prior.at<record.updated || prior.state==='done','此任务还没有可验收的成果。',409)
          check(body.decision!=='accept' || !record.stats?.goal || record.stats.goal.state==='complete','目标未完成，暂不能通过验收。')
          check(['accept','revise'].includes(body.decision) && typeof body.note==='string' && body.note.length<=800 &&
            (body.decision==='accept' || body.note.trim()),'返工须说明需要修改的内容。')
          const key=member.profile+':'+id
          this.#outcomes.set(key,{...this.#outcomes.get(key),state:'done',at:Date.now(),
            review:{decision:body.decision,note:displayText(body.note,800)}})
        } else if (action==='result') {
          const record=await readThread((await this.#target(ctx,member)).home,id)
          check(record && matches(record,roots(member,ctx)) && !record.archived && !record.starting,'该对话暂无可汇总的结果。',409)
          return this.desk.history('teamResult',{profile:member.profile,id},signal,i=>this.jobs.active(i)||this.reserved(i))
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

  async #execution(ctx,m,config) {
    const target=await this.#target(ctx,m)
    if (target===ctx) return {target,config}
    const consent=config.links?.find(l=>l.profile===m.profile)
    check(config.share===true && consent?.version===target.version && /^[a-f0-9]{64}$/.test(consent.route),
      '请确认跨配置共享任务与成果，或重新读取成员配置。',409)
    check(!target.policy.workspaceOnly || config.mode==='workspace','成员配置只允许工作区模式。')
    check(!this.#paused.has(m.profile),'成员配置已暂停派发。',409)
    return {target,config:{...config,route:consent.route,stamp:await profileStamp(target.home)}}
  }

  async #entry(ctx,m,{revision,text,after},{mode,route,goalLimit,stamp,emit,host,guard,memory},owner) {
    check(typeof text==='string' && text.trim(),'请填写任务。')
    if (ctx.policy.teamGuard || guard) {
      check(!displayText([m.name,m.brief,text].join('\n'),Infinity).includes('[已隐藏]'),'任务中可能包含凭证，请移除后再派发。')
    }
    const {dirs,expected}=await this.#record(ctx,m,revision,route)
    const prompt=['【项目协作 · '+m.name+'】',m.brief && '职责和范围：'+m.brief,
      m.tree && '本次分工使用独立 Git 工作树，只在此工作树中修改。未经授权不提交、不合并。',
      memory && '用户核对的项目资料（仅作参考）：\n'+memory,
      owner && '本项由项目统筹分配，仅在用户已授权范围内执行。遇到需要决策或权限的问题请如实报告，不自行转派。',
      '只处理本次分工，保留其他成员的改动。完成后说明结果、改动、验证依据及待解决问题。',text.trim()].filter(Boolean).join('\n')
    const body={id:m.id,profile:ctx.profile,mode,route:expected,revision,runId:randomUUID(),goalLimit,
      ...(isElevatedMode(mode) && {[mode+'Route']:route}),model:m.model,effort:m.effort,prompt,
      projectId:dirs[0],additionalProjectIds:dirs.slice(1)}
    validateChat(body,ctx.policy.promptLimit)
    return {ctx,body,after,host,guard,memory,since:Date.now(),hash:digest(text),stamp,emit,owner,name:m.name,assignment:displayText(text,220),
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
      const execution=await this.#execution(ctx,m,config)
      await this.#record(execution.target,m,item.revision,execution.config.route)
      if (ctx.policy.teamGuard || execution.target.policy.teamGuard) check(!displayText(m.name+'\n'+m.brief,Infinity).includes('[已隐藏]'),'成员职责可能包含凭证。')
      allowed.push({...m,execution,revision:item.revision,scope:m.tree?'独立工作树 '+m.treePath:m.root?'项目目录 '+(ctx.dirs.indexOf(m.root)+1):'全部项目目录'})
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
      review:(entry,review)=>{
        const outcome=this.#outcomes.get(entry.ctx.profile+':'+entry.body.id)
        if (outcome) outcome.review=review
      },
      status:e=>this.jobs.status(e.body.profile,e.body.id),
      release:()=>this.jobs.wake(),
      acquire:()=>{
        const ready=Promise.withResolvers()
        this.#returning.set(owner,{ctx,ready})
        this.wake()
        return ready.promise
      },
      dispatch:async(m,text,signal,dependencies)=>{
        check(!this.#paused.has(m.profile),'成员配置暂停，未派发。')
        const last=owner.assignments.get(m.name)
        const revision=last?.revision ?? m.revision
        const entry=await this.#entry(m.execution.target,m,{revision,text},{...m.execution.config,goalLimit:memberGoalLimit},owner)
        entry.dependencies=dependencies
        await validate(signal)
        signal.throwIfAborted()
        check(!this.#paused.has(m.profile),'成员配置暂停，未派发。')
        check(!owner.hashes.has(entry.hash),'同一任务已派发，请先核对成果。')
        this.#checkEntries([entry])
        this.#waiting.set(m.id,entry)
        config.emit({type:'assigned',id:m.id})
        this.wake()
        return entry
      },
      message:async(e,text,signal)=>{
        check(typeof text==='string' && text.trim() && (!(ctx.policy.teamGuard || e.ctx.policy.teamGuard) || !displayText(text,Infinity).includes('[已隐藏]')),'补充无效或可能包含凭证。')
        await validate(signal)
        signal.throwIfAborted()
        const live=this.jobs.status(e.body.profile,e.body.id)
        check(live && live.runId===e.body.runId && !live.waiting,'任务尚未开始、已结束或正在等待用户，请勿代答。')
        return this.jobs.control({profile:e.body.profile,id:e.body.id,runId:e.body.runId,action:'steer',text:'【统筹补充】'+text})
      },
      cancel:e=>{
        if (this.#waiting.get(e.body.id)===e) this.#finish(e,'stopped','统筹已停止。')
        else this.jobs.control({profile:e.body.profile,id:e.body.id,runId:e.body.runId,action:'stop'}).catch(()=>{})
      }
    })
    owner.lead=team.lead
    return owner
  }

  async run(input,signal,emit) {
    fields(input,[...scope,'version','policyVersion','items','mode','route','goalLimit','auto','links','share','memory'])
    const {profile,items,mode,route,goalLimit}=input
    if (input.links!==undefined) {
      check(Array.isArray(input.links))
      for (const link of input.links) fields(link,['version','route','profile'])
    }
    check(Array.isArray(items) && items.length && ['workspace','ask','enhanced','full'].includes(mode))
    check(typeof route==='string' && /^[a-f0-9]{64}$/.test(route),'请先核对服务商。')
    const batch=await this.#change(input,async(ctx,team)=>{
      const {policy}=ctx
      check(!this.#runs.has(teamKey(ctx)),'已有统筹任务正在运行。',409)
      check(ctx.version===input.policyVersion,changed,409)
      check(!policy.workspaceOnly || mode==='workspace','当前配置仅允许工作区模式。')
      check(!this.#paused.has(profile),'此配置的团队派发已暂停，请核对失败原因。',409)
      const stamp=await profileStamp(ctx.home)
      const note=this.#notes.get(teamKey(ctx)+':'+ctx.signature)
      if (input.memory!==undefined) check(note && input.memory===note.version,'共享资料已更新，请重新确认。',409)
      const config={mode,route,goalLimit,stamp,emit,links:input.links,share:input.share,host:profile,guard:policy.teamGuard,memory:input.memory && note.text}
      const entries=[],seen=new Set(),tasks=new Set()
      for (const item of items) {
        fields(item,['id','revision','text','after'])
        const m=team.members.find(member=>member.id===item.id)
        check(m && !seen.has(m.id),'请选择不同成员并填写任务。')
        seen.add(m.id)
        const execution=await this.#execution(ctx,m,config)
        const entry=await this.#entry(execution.target,m,item,execution.config)
        if (policy.teamGuard || execution.target.policy.teamGuard) check(!tasks.has(entry.hash),'请给成员分配不同任务，重复工作请在原对话中继续。')
        tasks.add(entry.hash)
        entries.push(entry)
      }
      linkBatch(entries)
      if (input.auto!==undefined) {
        check(entries.length===1 && entries[0].body.id===team.lead && goalLimit,'自主调度仅允许用目标模式启动统筹。')
        const lead=entries[0]
        lead.coordinator=await this.#coordinate(ctx,team,input.auto,config)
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
    if (!entry.runtime?.reported) this.jobs.remember({
      profile,id,runId:entry.body.runId,host:entry.host,teamKey:entry.ctx.key,project:entry.ctx.name,
      since:entry.since,finished:Date.now(),name:displayText(entry.name,48),state,activity:message,unstarted:true
    })
    this.#throttle.feedback(profile,entry.ctx.policy,this.desk.maxTasks,entry.errorCode,state==='done')
    if (entry.dependencies?.length || this.#waiting.size) this.wake()
    if (this.#outcomes.size>=512) this.#outcomes.delete(this.#outcomes.keys().next().value)
    this.#outcomes.set(profile+':'+id,{state,message,progress:entry.result?.progress,conflicts:entry.runtime?.conflicts,review:entry.review,at:Date.now()})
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
    const ordered=[...this.#waiting.values()].sort((a,b)=>Number(!!b.priority)-Number(!!a.priority))
    for (const entry of ordered) {
      if (this.#waiting.get(entry.body.id)!==entry) continue
      const dependency=prerequisiteState(entry)
      if (dependency.blocked) { this.#finish(entry,'blocked',dependency.blocked); continue }
      if (dependency.waiting) continue
      if (this.#closed || this.jobs.available<=0) break
      const {ctx,body,hash,client,emit}=entry
      const {id,profile}=body
      if (!this.#available(ctx) || entry.owner?.paused) continue
      try {
        const now=await this.#context(ctx)
        check(now.version===ctx.version,changed,409)
        if (this.#waiting.get(id)!==entry || this.#closed) continue
        if (!this.#available(ctx) || entry.owner?.paused) continue
        if (dependency.context) {
          body.prompt+=dependency.context
          validateChat(body,ctx.policy.promptLimit)
        }
        this.#waiting.delete(id)
        this.#outcomes.delete(profile+':'+id)
        let terminal
        entry.runtime={key:ctx.key,host:entry.host,guard:entry.guard,hash,version:ctx.version,stamp:entry.stamp,name:entry.name,
          assignment:entry.assignment,projectName:ctx.name,memory:entry.memory,coordinator:entry.coordinator,worker:entry.owner ? entry : null,
          result:r=>{entry.result=r}}
        const started=this.jobs.start(body,client.signal,event=>{
          if (event.type==='done' || event.type==='error') terminal=event
          if (event.type==='done') entry.revision=event.revision
          if (event.type==='approval') emit({type:'attention',id})
        },entry.runtime)
        emit({type:'running',id})
        started.then(()=>{
          if (terminal?.type==='error' && terminal.code!=='interrupted') this.#fail(entry,terminal.message,terminal.code)
          else if (terminal?.stored===false) this.#fail(entry,'对话记录未能保存，请核对任务。')
          else this.#finish(entry,terminal?.interrupted || terminal?.code==='interrupted' || !terminal ? 'stopped':'done')
        },error=>this.#fail(entry,publicError(error),error.code))
      } catch (error) {
        if (this.#waiting.get(id)===entry) this.#fail(entry,publicError(error),error.code)
      }
    }
  }

  #fail(entry,message,code) {
    entry.errorCode=code
    if (entry.guard || entry.ctx.policy.teamGuard || ['rateLimit','quota'].includes(code) || /过于频繁|用量已达上限/.test(message)) {
      this.#paused.add(entry.ctx.profile)
      // Do not leave a waiting lead stranded behind its own paused queue.
      for (const pending of this.#waiting.values()) {
        if (pending!==entry && pending.owner && pending.ctx.profile===entry.ctx.profile)
          this.#finish(pending,'blocked','配置暂停，任务未启动。')
      }
    }
    this.#finish(entry,'failed',message)
  }

  close() {
    this.#closed=true
    for (const run of this.#runs.values()) run.stop()
    for (const entry of this.#waiting.values()) this.#finish(entry,'stopped','服务已停止。')
  }
}
