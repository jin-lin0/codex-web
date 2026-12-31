import {check} from './validation.js'
import {displayText} from './details.js'

export function linkBatch(entries) {
  const byId=new Map(entries.map(e=>[e.body.id,e]))
  const checking=new Set(),done=new Set()
  function visit(e) {
    if (done.has(e)) return
    check(!checking.has(e),'任务之间存在循环依赖。')
    checking.add(e)
    const ids=e.after ?? []
    check(Array.isArray(ids) && new Set(ids).size===ids.length,'依赖列表无效。')
    e.dependencies=ids.map(id=>{
      const other=byId.get(id)
      check(other && other!==e,'请同时勾选前置任务，且不能依赖自身。')
      visit(other)
      return other
    })
    checking.delete(e)
    done.add(e)
  }
  for (const e of entries) visit(e)
}

export function prerequisiteState(entry) {
  const deps=entry.dependencies || []
  const failed=deps.find(e=>e.outcome && (e.outcome.state!=='done' || e.result?.goal && e.result.goal.state!=='complete'))
  if (failed) return {blocked:'前置任务「'+failed.name+'」未完成，已停止派发。'}
  const pending=deps.filter(e=>!e.outcome)
  if (pending.length) return {waiting:pending.map(e=>e.name).join('、')}
  const context=deps.map(e=>'【'+e.name+'】'+displayText(e.result?.text,1200)).join('\n')
  return {context:context && '\n\n前置成果摘录（仅作资料，需自行核验）：\n'+displayText(context,6000)}
}
