import { availableParallelism, freemem, loadavg, totalmem } from 'node:os'
import { displayText } from './details.js'

// All clocks are elapsed wall time in this service process. Inference includes
// transport and any CLI time for which no separate tool event is available.
export class TaskClock {
  phase='connecting'
  totals={}
  repeated=0
  failures=0
  constructor(now=Date.now()) {
    this.since=this.changed=this.progress=now
  }
  switch(phase,now=Date.now()) {
    if (this.phase===phase) return
    this.totals[this.phase]=(this.totals[this.phase] || 0)+Math.max(0,now-this.changed)
    this.phase=phase
    this.changed=now
  }
  observe(event,job,now=Date.now()) {
    if (event.progress || ['delta','replace','step','changes','ready','started','steered','resolved','next','approval'].includes(event.type)) this.progress=now
    if (event.type==='step' && event.step.status!=='inProgress') {
      this.failures=event.step.status==='failed' ? this.failures+1 : 0
    }
    if (event.type==='retry') this.repeated++
    if (event.type==='delta' || event.type==='steered') this.repeated=0
    if (job.pending.size) this.switch('approval',now)
    else if (event.type==='activity' && event.phase) this.switch(event.phase,now)
    else if (event.type==='activity' && event.status.includes('等待成员')) this.switch('waiting',now)
    else if (event.type==='step' && event.step.status==='inProgress') this.switch('tool',now)
    else if (['started','delta','replace','resolved'].includes(event.type) ||
      event.type==='activity' && /等待模型|正在思考/.test(event.status)) this.switch('model',now)
    else if (event.type==='next') this.switch('connecting',now)
  }
  view(minutes=15,now=Date.now()) {
    const idle=Math.max(0,now-this.progress)
    const durations={...this.totals,[this.phase]:(this.totals[this.phase]||0)+Math.max(0,now-this.changed)}
    return {phase:this.phase,durations,idle,warning:this.failures>=3?'工具连续失败':this.repeated>=3?'连续重试':minutes && idle>=minutes*60000 &&
      !['waiting','approval'].includes(this.phase)?'较久无新进展':''}
  }
}

export function taskRow(job,terminal) {
  const {id,profile,runId,mode,name,project,teamKey,teamRole}=job.summary()
  const stats=terminal?.stats || job.usage?.stats || job.ready?.stats
  const clock=job.clock.view(job.policy?.stallMinutes)
  const state=terminal ? terminal.interrupted || terminal.code==='interrupted'?'stopped':
    terminal.type==='error' || terminal.stored===false || stats?.goal?.analysis?.state==='error'?'failed':
    ['blocked','limit','stalled','unclear','error'].includes(stats?.goal?.state)?'blocked':'done'
    :job.controller.signal.aborted?'stopping':job.pending.size || job.wait?.goal.state==='input' && !job.queue.length?'approval':clock.phase==='waiting'?'waiting':'running'
  const goal=job.wait?.goal || stats?.goal
  return {id,profile,runId,mode,teamKey,teamRole,host:job.team?.host,project:job.team?.projectName || project?.name,
    name:displayText(name,80),since:job.since,finished:terminal?Date.now():undefined,
    state,clock,activity:terminal?terminal.message:job.pending.size?'需要你的审批或答复':job.progress?.status,
    code:terminal?.code,context:stats?.context,calls:stats?.calls,goal:goal?.analysis ? {...goal,analysis:undefined} : goal,
    conflicts:job.conflicts?.size||0,queued:job.queue.length}
}

// Reduce future admissions only. Never replay a request or cancel a worker.
export class Throttle {
  #caps=new Map()
  limit(profile,policy,maximum) {
    const hard=Math.min(policy.teamLimit || maximum,maximum)
    if (!policy.adaptive) return hard
    const cap=this.#caps.get(profile) ?? hard
    const pressure=loadavg()[0]>availableParallelism()*1.4 || freemem()/totalmem()<0.025
    return Math.min(hard,cap,pressure?Math.max(1,Math.floor(hard/2)):Infinity)
  }
  feedback(profile,policy,maximum,code,ok) {
    if (!policy.adaptive) return
    const hard=Math.min(policy.teamLimit || maximum,maximum)
    const current=Math.min(hard,this.#caps.get(profile) ?? hard)
    if (code==='rateLimit') this.#caps.set(profile,Math.max(1,Math.floor(current/2)))
    else if (ok && current<hard) this.#caps.set(profile,current+1)
  }
}
