import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,realpath,copyFile,readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,client,replyText,toolAction} from './fixture.js'
import {readEvents} from '../public/api.js'

async function teamSetup(t,options={},profile='demo') {
  const app=await fixture(options)
  t.after(()=>app.close())
  const home=await realpath(app.home)
  if (profile==='pirten') {
    await mkdir(join(home,'.codex-pirten'))
    await copyFile(join(home,'.codex-demo/config.toml'),join(home,'.codex-pirten/config.toml'))
  }
  const {post,api}=await client(app)
  const paths=['a','b'].map(name=>join(home,name))
  await Promise.all(paths.map(p=>mkdir(p)))
  const {key,dirs}=await api('workspace',{action:'save',version:'',paths})
  const base={profile,key,signature:dirs.map(d=>d.id).join()}
  const {connection}=await api('defaults',{profile,projectId:dirs[0].id})
  const load=()=>api('team',{...base,action:'load'})
  const change=(team,action,data)=>api('team',{...base,version:team.version,action,...data})
  const add=(team,name,data)=>change(team,'save',{name,brief:'测试职责',root:'',...data})
  const run=(team,items,extra)=>post('teamRun',{...base,version:team.version,policyVersion:team.policyVersion,
    route:connection.route,mode:'workspace',items:items.map(([m,text])=>({id:m.id,revision:m.revision,text})),...extra})
  return {app,api,post,base,dirs,load,change,add,run,home}
}

test('团队按项目与配置隔离，成员可单挂目录，跨重启恢复同一对话，汇总只取最后回复',async t=>{
  const {app,api,base,dirs,load,add,run,change,home}=await teamSetup(t,{respond:e=>replyText(e,'核验通过 '+e.n)})
  const initial=await load()
  assert.equal(initial.guard,false)
  assert.equal(initial.limit,10)
  const lead=await add(initial,'统筹')
  const first=await add(lead,'验证',{root:dirs[1].id})
  assert.equal(first.lead,first.members[0].id)
  await assert.rejects(add(lead,'过期'),/变化/)
  await assert.rejects(add(first,'重复绑定',{attach:first.members[0].id}))
  await assert.rejects(add(first,'错目录',{root:'abc'}))
  assert.equal((await api('team',{...base,profile:'ocean',action:'load'})).members.length,0)
  assert.equal(app.requests.length,0)
  const stream=await run(first,[[first.members[1],'完成测试']])
  const events=await Array.fromAsync(readEvents(stream.body))
  assert.equal(events.at(-1).state,'done',JSON.stringify(events))
  assert.equal((await run(first,[[first.members[1],'完成测试']])).status,409)
  const saved=await load()
  const member=saved.members[1]
  assert.equal(member.revision,1)
  assert.equal((await change(saved,'result',{id:member.id})).text,'核验通过 1')
  const chat={profile:base.profile,id:member.id}
  const opened=await api('openChat',chat)
  assert.equal(opened.project.id,dirs[1].id)
  assert.equal(opened.messages.length,2)
  const more=await run(saved,[[member,'继续检查']])
  assert.equal((await Array.fromAsync(readEvents(more.body))).at(-1).state,'done')
  assert.ok(app.requests[1].text.includes('完成测试'))
  assert.equal((await api('openChat',chat)).messages.length,4)
  const path=join(home,'.codex-demo/web-teams',base.key+'.json')
  assert.doesNotMatch(await readFile(path,'utf8'),/继续检查|核验通过|完成测试/)
  await app.restart()
  const next=await client(app)
  const restored=await next.api('team',{...base,action:'load'})
  assert.equal(restored.members[1].id,member.id)
  assert.equal(restored.members[1].revision,2)
  const removed=await next.api('team',{...base,action:'remove',id:member.id,version:restored.version})
  assert.equal(removed.members.length,1)
  assert.equal((await next.api('openChat',chat)).messages.length,4)
  const attach={...base,action:'save',version:removed.version,attach:member.id,name:'复核',root:'',brief:''}
  assert.equal((await next.post('team',attach)).status,400)
  assert.equal((await next.api('team',{...attach,root:dirs[1].id})).members[1].id,member.id)
})

test('总并发限制下团队任务排队，可单独取消，且不能重复派发或抢占普通对话',async t=>{
  const {app,api,load,add,change,run}=await teamSetup(t)
  await api('taskSettings',{previous:10,maxTasks:1})
  const team=await add(await add(await load(),'A'),'B')
  const [a,b]=team.members
  const stream=await run(team,[[a,'停止测试'],[b,'第二项']])
  const events=readEvents(stream.body)
  assert.equal((await events.next()).value.type,'accepted')
  assert.equal((await events.next()).value.type,'running')
  const busy=await load()
  assert.equal(busy.members[1].state,'queued')
  const runId=busy.members[1].runId
  await assert.rejects(change(busy,'stop',{id:b.id,runId:randomUUID()}))
  await change(busy,'stop',{id:b.id,runId})
  const end=await Array.fromAsync(events)
  assert.equal(end.find(e=>e.id===b.id).state,'stopped')
  assert.equal(end.find(e=>e.id===a.id).state,'done')
  assert.equal(app.requests.length,1)
})

test('只改交接次数不影响团队续做和已排队成员，成员使用新阈值',{timeout:45000},async t=>{
  const {api,post,base,load,add,run}=await teamSetup(t,{respond(e){
    if (e.n===1) return toolAction(e,'request_user_input',{questions:[{header:'核对',id:'scope',question:'继续吗？',
      options:[{label:'是',description:'继续'},{label:'否',description:'停止'}]}]})
    return replyText(e,e.n===2?'还有一项。\n【目标继续】':'已完成。\n【目标完成】')
  }})
  await api('taskSettings',{previous:10,maxTasks:1})
  const {profile}=base
  const initial=await api('policy',{profile})
  const {policy,version}=await api('policy',{profile,version:initial.version,policy:{...initial.policy,auto:true}})
  const team=await add(await add(await load(),'A'),'B')
  const [a,b]=team.members
  const stream=await run(team,[[a,'检查第一项'],[b,'检查第二项']],{goalLimit:2})
  const finished=[]
  for await (const event of readEvents(stream.body)) {
    if (event.type==='finished') finished.push(event.state)
    if (event.type!=='attention') continue
    await api('policy',{profile,version,policy:{...policy,prepare:1,force:8}})
    const [active,queued]=(await load()).members
    assert.equal(active.stats.force,8)
    assert.equal(queued.state,'queued')
    const job={profile,id:a.id,runId:active.runId}
    const watch=await post('watch',job)
    for await (const e of readEvents(watch.body)) {
      if (e.kind==='question') await api('control',{...job,action:'answer',requestId:e.requestId,answers:['继续']})
    }
  }
  assert.deepEqual(finished,['done','done'])
  const [first,second]=(await load()).members
  assert.equal(first.stats.segment,2,JSON.stringify(first.stats))
  assert.equal(second.stats.force,8)
})

test('Pirten 团队拒绝重复任务和疑似凭证，首个失败暂停后续任务，明确恢复才继续',async t=>{
  const {app,api,load,add,run,change}=await teamSetup(t,{failure:({n})=>n===1?{status:400,
    error:{code:'invalid_request_error',message:'本站不支持上下文压缩'}}:undefined},'pirten')
  const defaults=await load()
  assert.equal(defaults.guard,true)
  assert.equal(defaults.profileLimit,10)
  assert.equal(defaults.limit,10)
  const {version,policy}=await api('policy',{profile:'pirten'})
  await api('policy',{profile:'pirten',version,policy:{...policy,teamLimit:1,allowAgents:true}})
  const team=await add(await add(defaults,'研究'),'验证')
  const [a,b]=team.members
  assert.equal((await run(team,[[a,'完成  任务'],[b,'完成 任务']])).status,400)
  assert.equal((await run(team,[[a,'API_KEY=fixture-only']])).status,400)
  assert.equal(app.requests.length,0)
  const stream=await run(team,[[a,'实现数据清理'],[b,'实现独立测试']],{goalLimit:2})
  const events=readEvents(stream.body)
  assert.equal((await events.next()).value.type,'accepted')
  assert.equal((await events.next()).value.type,'running')
  assert.equal((await events.next()).value.state,'failed')
  const paused=await load()
  assert.equal(paused.paused,true)
  assert.equal(paused.members[0].nextHandoff,true)
  assert.equal(paused.members[1].state,'queued')
  assert.equal(app.requests.length,1)
  assert.match(app.requests[0].text,/Never delegate/)
  await change(paused,'resume')
  const rest=await Array.fromAsync(events)
  assert.equal(rest.at(-1).id,b.id)
  assert.equal(rest.at(-1).state,'done')
  assert.ok(app.requests.slice(1).every(r=>!r.text.includes('实现数据清理')))
})

test('旧版轮数错误可在打开原对话时恢复原因，团队保护不会自动重试',async t=>{
  const {app,home,load,add,run,api}=await teamSetup(t,{failure:()=>({status:400,type:'error',
    error:{code:'invalid_request_error',type:'invalid_request_error',
      message:'当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分。'}})},'pirten')
  const team=await add(await load(),'核验')
  const stream=await run(team,[[team.members[0],'检查已有工作']],{goalLimit:3})
  const events=await Array.fromAsync(readEvents(stream.body))
  assert.equal(events.at(-1).state,'failed')
  assert.match(events.at(-1).message,/100 次调用上限/)
  const path=join(home,'.codex-pirten/web-threads',team.lead+'.json')
  const record=JSON.parse(await readFile(path,'utf8'))
  delete record.stats.sessionLimit
  Object.assign(record.stats,{calls:100,nativeCalls:100})
  record.starting=false
  await writeFile(path,JSON.stringify(record))
  const before=(await load()).members[0]
  assert.equal(before.nextHandoff,true)
  assert.equal(before.stats.sessionLimit,undefined)
  const chat=await api('openChat',{profile:'pirten',id:team.lead})
  assert.equal(chat.stats.sessionLimit,100)
  assert.equal((await load()).members[0].stats.sessionLimit,100)
  assert.equal(app.requests.length,1)
  assert.doesNotMatch(JSON.stringify({events,chat}),/本次请求不计分/)
})

test('不同项目不共用成员，未开启团队保护的配置可独立安排任务，手动任务不受团队派发上限限制',async t=>{
  const {app,api,post,load,add,run,base,dirs,home}=await teamSetup(t)
  const {version,policy}=await api('policy',{profile:base.profile})
  await api('policy',{profile:base.profile,version,policy:{...policy,teamLimit:1}})
  const group=await add(await load(),'测试')
  const paths=[join(home,'a')]
  const {key}=await api('workspace',{action:'save',paths,version:(await api('projects')).version})
  const other={...base,key,signature:dirs[0].id,action:'load'}
  assert.equal((await api('team',other)).members.length,0)
  assert.equal((await post('team',{...other,signature:base.signature})).status,409)
  const first=await run(group,[[group.members[0],'停止测试']])
  const events=readEvents(first.body)
  assert.equal((await events.next()).value.type,'accepted')
  assert.equal((await events.next()).value.type,'running')
  assert.equal((await load()).available,0)
  const direct=await post('ask',{profile:base.profile,id:randomUUID(),prompt:'普通消息',model:'',effort:'',revision:0,route:''})
  assert.equal((await Array.fromAsync(readEvents(direct.body))).at(-1).type,'done')
  assert.equal((await Array.fromAsync(events)).at(-1).state,'done')
  assert.equal(app.requests.length,2)
})

test('派发前复查权限、版本、目标上限和绑定，失效配置不会产生请求',async t=>{
  const {app,api,base,load,add,run}=await teamSetup(t)
  const first=await add(await load(),'测试')
  const {policy,version}=await api('policy',{profile:base.profile})
  await api('policy',{profile:base.profile,version,policy:{...policy,workspaceOnly:true}})
  const tasks=[[first.members[0],'执行测试']]
  assert.equal((await run(first,tasks)).status,409)
  const team=await load()
  for (const opt of [{goalLimit:101},{mode:'chat'},{mode:'full'},{route:'invalid'}]) {
    assert.equal((await run(team,tasks,opt)).status,400)
  }
  assert.equal(app.requests.length,0)
})

function autonomous(team,settings={}) {
  return {goalLimit:4,auto:{members:team.members.filter(m=>m.id!==team.lead).map(({id,revision})=>({id,revision})),
    memberGoalLimit:3,assignmentLimit:5,...settings}}
}

test('自主统筹通过真实 CLI 调用团队工具，只有一个名额时可让出名额并复核成员 Goal 成果',{timeout:45000},async t=>{
  let leadCalls=0,workerCalls=0
  const outputs=[]
  const {app,load,add,run,api}=await teamSetup(t,{respond:e=>{
    if (!e.payload.tools.some(tool=>tool.name==='team_assign')) {
      return replyText(e,++workerCalls===1?'继续整理数据。\n【目标继续】':'数据校验完成。\n【目标完成】')
    }
    outputs.push(JSON.stringify(e.payload.input.filter(i=>i.type==='function_call_output').at(-1)?.output))
    switch (++leadCalls) {
      case 1:return toolAction(e,'team_status',{})
      case 2:return toolAction(e,'team_assign',{member:'数据工程',task:'检查数据并核验结果'})
      case 3:return toolAction(e,'team_wait',{})
      case 4:return toolAction(e,'team_result',{member:'数据工程'})
      default:return replyText(e,'已核对成员结果。\n【目标完成】')
    }
  }},'pirten')
  await api('taskSettings',{maxTasks:1,previous:10})
  const team=await add(await add(await load(),'统筹'),'数据工程')
  const stream=await run(team,[[team.members[0],'完成数据分析']],autonomous(team))
  const events=await Array.fromAsync(readEvents(stream.body))
  assert.equal(events.at(-1).state,'done',JSON.stringify(events))
  assert.equal(workerCalls,2,JSON.stringify(outputs))
  assert.equal(leadCalls,5)
  assert.match(outputs[1],/数据工程/)
  assert.match(outputs[2],/accepted/)
  assert.match(outputs[3],/数据校验完成/)
  assert.match(outputs[4],/数据校验完成/)
  const final=await load()
  assert.equal(final.coordination,undefined)
  assert.equal(final.members[0].stats.goal.state,'complete')
  assert.deepEqual(final.members[1].stats.goal,{state:'complete',used:1,limit:3})
  assert.equal(app.requests.filter(r=>r.tools.includes('team_assign')).length,5)
  assert.ok(app.requests.every(r=>!r.tools.includes('spawn_agent')))
})

test('自主统筹只允许授权名单，拒绝重复和超出预算，既有会话一次交接后保留历史',{timeout:45000},async t=>{
  let lead=0
  const outputs=[]
  const {app,load,add,run,api}=await teamSetup(t,{respond:e=>{
    if (!e.payload.tools.some(tool=>tool.name==='team_assign')) return replyText(e,'已验证。\n【目标完成】')
    outputs.push(JSON.stringify(e.payload.input.filter(i=>i.type==='function_call_output').at(-1)?.output))
    switch (++lead) {
      case 1:return toolAction(e,'team_assign',{member:'其他',task:'不应派发'})
      case 2:return toolAction(e,'team_assign',{member:'验证',task:'读取和测试'})
      case 3:return toolAction(e,'team_wait',{member:'验证'})
      case 4:return toolAction(e,'team_assign',{member:'验证',task:'再次检查'})
      default:return replyText(e,'完成。\n【目标完成】')
    }
  }})
  const old=await add(await add(await add(await load(),'统筹'),'验证'),'其他')
  await Array.fromAsync(readEvents((await run(old,[[old.members[0],'初始记录']])).body))
  const team=await load()
  assert.equal(team.members[0].needsHandoff,true)
  const [leader,m]=team.members
  const options=autonomous(team,{members:[{id:m.id,revision:0}],assignmentLimit:1})
  const events=await Array.fromAsync(readEvents((await run(team,[[leader,'授权验证']],options)).body))
  assert.equal(events.at(-1).state,'done',JSON.stringify(events))
  assert.match(outputs[1],/授权/)
  assert.match(outputs[4],/预算/)
  assert.ok(!app.requests.some(r=>r.text.includes('项目协作 · 其他')))
  const after=await load()
  assert.equal(after.members[0].needsHandoff,false)
  assert.equal(after.members[0].stats.segment,2)
  const chat=await api('openChat',{profile:'demo',id:leader.id})
  assert.match(chat.messages[0].text,/初始记录/)
})

test('自主统筹等待中可暂停新派发、整组停止，未执行的任务不会启动',{timeout:45000},async t=>{
  let leadCalls=0
  const {load,add,run,api,post,change}=await teamSetup(t,{respond:e=>{
    if (e.payload.tools.some(t=>t.name==='team_assign')) {
      if (++leadCalls===1) return toolAction(e,'team_assign',{member:'检查',task:'需用户决策的检查'})
      if (leadCalls===2) return toolAction(e,'team_assign',{member:'补充',task:'等待中的辅助任务'})
      if (leadCalls===3) return toolAction(e,'team_wait',{})
      return replyText(e,'结束。')
    }
    if (e.n>4) return replyText(e,'暂停。\n【目标受阻】')
    return toolAction(e,'request_user_input',{questions:[{header:'核对',id:'scope',question:'需要确认吗？',
      options:[{label:'是',description:'需要'},{label:'否',description:'不需要'}]}]})
  }})
  await api('taskSettings',{maxTasks:1,previous:10})
  const team=await add(await add(await add(await load(),'统筹'),'检查'),'补充')
  const [lead,a,b]=team.members
  const bad=autonomous(team,{members:[{id:lead.id,revision:0}]})
  assert.equal((await run(team,[[lead,'错误授权']],bad)).status,400)
  assert.equal((await run(team,[[lead,'无效预算']],autonomous(team,{assignmentLimit:0}))).status,400)
  const stream=await run(team,[[lead,'给两位成员分配独立任务']],autonomous(team))
  const events=readEvents(stream.body)
  let next
  while (!(next=await events.next()).done && next.value.type!=='attention') {}
  assert.equal(next.value?.id,a.id)
  const active=await load()
  assert.ok(active.coordination.waiting)
  assert.equal(active.members[2].state,'queued')
  const paused=await change(active,'pauseLead',{id:lead.id})
  assert.ok(paused.coordination.paused)
  await assert.rejects(add(paused,'改变权限'),/自主调度/)
  assert.equal((await post('control',{profile:'demo',id:lead.id,runId:active.members[0].runId,action:'queue',text:'其他工作'})).status,409)
  await change(paused,'stop',{id:lead.id,runId:active.members[0].runId})
  const finished=await Array.fromAsync(events)
  for (const id of [lead.id,a.id,b.id]) assert.equal(finished.find(e=>e.id===id && e.type==='finished')?.state,'stopped',JSON.stringify(finished))
  assert.equal((await load()).coordination,undefined)
  assert.deepEqual(await api('running',{profile:'demo'}),[])
})

test('自主统筹漏取成果时只补一次核对，成员续做预算独立，模型不能扩大名单或授权',{timeout:45000},async t=>{
  let lead=0,member=0
  const received=[]
  const {load,add,run,api}=await teamSetup(t,{respond:e=>{
    if (!e.payload.tools.some(t=>t.name==='team_assign')) {
      member++
      return replyText(e,'尚有工作 '+member+'。\n【目标继续】')
    }
    received.push(JSON.stringify(e.payload.input))
    if (++lead===1) return toolAction(e,'team_assign',{member:'验证',task:'不应接受',mode:'full'})
    if (lead===2) return toolAction(e,'team_assign',{member:'验证',task:'执行验证'})
    if (lead===3) return replyText(e,'过早结束。\n【目标完成】')
    if (lead===4) return toolAction(e,'team_wait',{})
    return replyText(e,'成员达到上限。\n【目标受阻】')
  }})
  const team=await add(await add(await load(),'统筹'),'验证')
  const stream=await run(team,[[team.members[0],'完整核验']],autonomous(team,{memberGoalLimit:1}))
  const events=await Array.fromAsync(readEvents(stream.body))
  assert.equal(events.at(-1).state,'done')
  assert.match(received[1],/不支持的字段/)
  assert.match(received[3],/请调用 team_wait/)
  assert.match(received[4],/limit/)
  assert.equal(member,2)
  const final=await load()
  assert.deepEqual(final.members[1].stats.goal,{state:'limit',limit:1,used:1})
  assert.equal(final.members[0].stats.goal.state,'blocked')
  assert.equal(final.members[0].stats.goal.used,1)
  assert.deepEqual(await api('running',{profile:'demo'}),[])
})

test('自主统筹结束后恢复普通对话，原生工具即使仍已注册也不能再派发',{timeout:45000},async t=>{
  let received
  const {app,api,post,load,add,run,dirs}=await teamSetup(t,{respond:e=>{
    if (e.n===1) return replyText(e,'本次目标无需分工。\n【目标完成】')
    if (e.n===2) return toolAction(e,'team_assign',{member:'复核',task:'不应执行的任务'})
    received=JSON.stringify(e.payload.input.filter(i=>i.type==='function_call_output').at(-1)?.output)
    return replyText(e,'已停止。')
  }})
  const team=await add(await add(await load(),'统筹'),'复核')
  const job=await run(team,[[team.members[0],'核对项目']],autonomous(team))
  assert.equal((await Array.fromAsync(readEvents(job.body))).at(-1).state,'done')
  const key={profile:'demo',id:team.lead}
  const {revision,route}=await api('openChat',key)
  const response=await post('ask',{...key,revision,route,mode:'workspace',model:'',effort:'',prompt:'普通追问',
    projectId:dirs[0].id,additionalProjectIds:[dirs[1].id]})
  assert.equal((await Array.fromAsync(readEvents(response.body))).at(-1).type,'done')
  assert.match(received,/未授权团队调度/)
  assert.equal(app.requests.length,3)
  assert.equal((await load()).members[1].stored,false)
})

test('手动依赖先验环、按顺序提供前置成果，资料和验收不作为任务落盘',async t=>{
  const {app,api,base,load,add,run,change}=await teamSetup(t,{respond:e=>replyText(e,'可核对的证据'+e.n)})
  const team=await add(await add(await load(),'研发'),'验证')
  const [a,b]=team.members
  const note=await api('notes',{...base,text:'审阅过的规范',version:''})
  await assert.rejects(api('notes',{...base,text:'过期',version:''}),/变化/)
  const items=[{id:b.id,text:'验证成果',revision:0,after:[a.id]},{id:a.id,text:'执行改动',revision:0,after:[b.id]}]
  assert.equal((await run(team,[],{items})).status,400)
  assert.equal(app.requests.length,0)
  items[1].after=[]
  const events=await Array.fromAsync(readEvents((await run(team,[],{items,memory:note.version})).body))
  assert.deepEqual(events.filter(e=>e.type==='running').map(e=>e.id),[a.id,b.id])
  assert.equal(events.at(-1).state,'done',JSON.stringify(events))
  assert.match(app.requests[0].text,/审阅过的规范/)
  assert.match(app.requests[1].text,/可核对的证据1/)
  const next=await load()
  const review={id:b.id,decision:'revise',note:'补充测试'}
  await assert.rejects(change(next,'review',{...review,revision:0}),/变化/)
  const after=await change(next,'review',{...review,revision:1})
  assert.equal(after.members[1].review.note,'补充测试')
  const dashboard=await api('tasks')
  assert.equal(dashboard.recent.length,2)
  assert.equal(dashboard.occupied,0)
  assert.doesNotMatch(JSON.stringify(dashboard),/可核对的证据|审阅过的规范/)
  await app.restart()
  assert.equal((await (await client(app)).api('notes',base)).text,'')
})

test('跨配置只向明确核对过的连接派发，使用成员自己的模型和历史',async t=>{
  const {app,load,add,dirs,run,api}=await teamSetup(t,{respond:e=>replyText(e,'完成核验')})
  const team=await add(await add(await load(),'统筹'),'复核',{profileName:'ocean',model:'demo-model',effort:'medium'})
  const m=team.members[1]
  assert.equal(m.profile,'ocean')
  const {connection}=await api('defaults',{profile:m.profile,projectId:dirs[0].id})
  const links=[{profile:m.profile,version:m.version,route:connection.route}]
  const items=[[m,'检查交付']]
  assert.equal((await run(team,items,{links})).status,409)
  assert.equal((await run(team,items,{links:[{...links[0],version:''}],share:true})).status,409)
  assert.equal(app.requests.length,0)
  const result=await Array.fromAsync(readEvents((await run(team,items,{links,share:true})).body))
  assert.equal(result.at(-1).state,'done',JSON.stringify(result))
  assert.equal((await api('openChat',{id:m.id,profile:m.profile})).messages.at(-1).text,'完成核验')
  assert.equal((await load()).members[1].revision,1)
})

test('自主调度单并发下可传递消息、按前置任务出队、读取并验收成果',{timeout:45000},async t=>{
  let lead=0,worker=0
  const seen=[]
  const {load,add,run,api}=await teamSetup(t,{respond:e=>{
    seen.push(JSON.stringify(e.payload.input))
    if (e.payload.tools.some(t=>t.name==='team_assign')) {
      if (++lead===1) return toolAction(e,'team_assign',{member:'开发',task:'实现测试功能'})
      if (lead===2) return toolAction(e,'team_assign',{member:'测试',task:'检查改动',after:['开发']})
      if (lead===3) return toolAction(e,'team_wait',{})
      if (lead===4) return toolAction(e,'team_review',{member:'测试',decision:'accept',note:'已核对'})
      return replyText(e,'集成完成。\n【目标完成】')
    }
    if (++worker===1) return toolAction(e,'team_share',{member:'测试',text:'先检查边界数据'})
    if (worker===3) return toolAction(e,'team_inbox',{})
    return replyText(e,'成员结果'+worker+'\n【目标完成】')
  }})
  await api('taskSettings',{previous:10,maxTasks:1})
  const team=await add(await add(await add(await load(),'统筹'),'开发'),'测试')
  const response=await run(team,[[team.members[0],'协作验证']],autonomous(team))
  const events=await Array.fromAsync(readEvents(response.body))
  assert.equal(events.at(-1).state,'done',JSON.stringify(events))
  assert.equal(worker,4)
  assert.match(seen[6],/先检查边界数据/)
  assert.equal((await load()).members[2].review.decision,'accept')
})

test('保护策略暂停时结束尚未启动的自主分工，等待中的统筹取得失败原因，不重发',{timeout:45000},async t=>{
  let lead=0,failed=0,received=''
  const {api,load,add,run}=await teamSetup(t,{
    failure:({payload})=>{
      if (payload.tools.some(t=>t.name==='team_assign')) return
      failed++
      return {status:400,error:{code:'invalid_request_error',message:'本站不支持上下文压缩'}}
    },
    respond:e=>{
      if (++lead===1) return toolAction(e,'team_assign',{member:'甲',task:'检查路径'})
      if (lead===2) return toolAction(e,'team_assign',{member:'乙',task:'验证数据'})
      if (lead===3) return toolAction(e,'team_wait',{})
      received=JSON.stringify(e.payload.input)
      return replyText(e,'需要确认。\n【目标受阻】')
    }
  },'pirten')
  await api('taskSettings',{previous:10,maxTasks:1})
  const team=await add(await add(await add(await load(),'统筹'),'甲'),'乙')
  const response=await run(team,[[team.members[0],'组织核验']],autonomous(team))
  const events=await Array.fromAsync(readEvents(response.body))
  assert.equal(failed,1)
  assert.match(received,/未启动/)
  assert.ok(events.some(e=>e.type==='finished' && e.state==='blocked'))
  assert.equal((await load()).paused,true)
  const data=await api('tasks')
  assert.equal(data.active.length+data.queue.length,0)
  assert.ok(data.recent.some(e=>e.unstarted && e.state==='blocked'))
})

test('任务中心显示排队原因，成员可优先启动，取消必须匹配本次运行',async t=>{
  const {api,load,add,run,change}=await teamSetup(t)
  await api('taskSettings',{previous:10,maxTasks:1})
  let team=await load()
  for (const name of ['统筹','甲','乙','丙']) team=await add(team,name)
  const [lead,a,b,c]=team.members
  const stream=await run(team,[[lead,'停止测试'],[a,'验证路径'],[b,'检查分组'],[c,'检查输出']])
  const events=readEvents(stream.body)
  assert.equal((await events.next()).value.type,'accepted')
  assert.equal((await events.next()).value.id,lead.id)
  const board=await api('tasks')
  assert.equal(board.queue.length,3)
  assert.equal(board.queue[0].activity,'等待执行名额')
  const priority=board.queue.find(e=>e.id===b.id)
  await change(await load(),'priority',{id:b.id,runId:priority.runId})
  const {id,profile,runId}=board.queue.find(e=>e.id===c.id)
  await assert.rejects(api('cancelQueued',{id,profile,runId:randomUUID()}))
  await api('cancelQueued',{id,profile,runId})
  const rest=await Array.fromAsync(events)
  assert.deepEqual(rest.filter(e=>e.type==='running').map(e=>e.id),[b.id,a.id])
  assert.ok((await api('tasks')).recent.some(row=>row.id===id && row.unstarted && row.state==='stopped'))
})
