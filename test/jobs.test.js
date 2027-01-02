import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, client, toolAction, replyText } from './fixture.js'
import { readEvents } from '../public/api.js'
import { handoffDue } from '../public/rules.js'
import { handoff } from '../src/policy.js'
import { goalAnswer, goalReminder } from '../src/goal.js'
import { Approvals } from '../src/approvals.js'
import { Jobs } from '../src/jobs.js'
import { beginTurn, newChat, runTurn } from '../public/chat.js'

async function setup(t,options={},profile='demo') {
  const app = await fixture(options)
  t.after(()=>app.close())
  const {post,api} = await client(app)
  const key = {id:randomUUID(),profile}
  const job = {...key,runId:randomUUID()}
  const body = {...job,model:'',effort:'',revision:0,route:'',mode:'ask',prompt:'停止测试'}
  const home = join(app.home,'.codex-'+profile)
  if (profile==='pirten') {
    await mkdir(home)
    await copyFile(join(app.home,'.codex-demo','config.toml'),join(home,'config.toml'))
  }
  const index = async ()=>JSON.parse(await readFile(join(home,'web-threads',key.id+'.json'),'utf8'))
  async function send(prompt,extra={}) {
    const stream = await post('ask',{...body,prompt,runId:randomUUID(),...extra})
    const events = await Array.fromAsync(readEvents(stream.body))
    const done = events.at(-1)
    assert.equal(done.type,'done',JSON.stringify(done))
    body.route = events.find(e=>e.type==='ready').route
    body.revision = done.revision
    return {events,done}
  }
  return {app,post,api,body,key,job,home,index,send}
}

test('并发任务共享本机设置，重启生效，调低时已接收的任务不中断',async t=>{
  const {app,api,post,body}=await setup(t)
  assert.deepEqual(await api('taskSettings'),{maxTasks:10})
  for (const maxTasks of [0,-1,1.5,'8']) {
    assert.equal((await post('taskSettings',{maxTasks,previous:10})).status,400)
  }
  await api('taskSettings',{maxTasks:1,previous:10})
  assert.equal((await post('taskSettings',{maxTasks:3,previous:10})).status,409)
  await app.restart()
  const next=await client(app)
  const other={...body,id:randomUUID(),runId:randomUUID(),profile:'ocean'}
  const first=await next.post('ask',body)
  assert.equal((await next.post('ask',other)).status,429)
  await next.api('taskSettings',{maxTasks:8,previous:1})
  const second=await next.post('ask',other)
  assert.equal(second.status,200)
  await next.api('taskSettings',{maxTasks:1,previous:8})
  assert.equal((await next.post('ask',{...body,id:randomUUID()})).status,429)
  for (const stream of [first,second]) {
    const end=(await Array.fromAsync(readEvents(stream.body))).at(-1)
    assert.equal(end.type,'done')
    assert.equal(end.interrupted,false)
  }
})

test('原生联网搜索默认关闭，工具模式可跟随 CLI，仅聊天不继承',async t=>{
  const {app,api,post,send,home}=await setup(t)
  const file=join(home,'config.toml')
  const config='web_search = "live"\n'+await readFile(file,'utf8')
  await writeFile(file,config)
  const profile='demo'
  const {policy,version}=await api('policy',{profile})
  assert.equal(policy.webSearch,'disabled')
  assert.equal(policy.allowHooks,false)
  assert.equal((await post('policy',{profile,version,policy:{...policy,webSearch:'unknown'}})).status,400)
  await send('搜索策略一')
  assert.ok(!app.requests.at(-1).tools.includes('web_search'))
  await api('policy',{profile,version,policy:{...policy,webSearch:'cli'}})
  await send('搜索策略二')
  assert.ok(app.requests.at(-1).tools.includes('web_search'))
  await send('仅聊天',{mode:'chat'})
  assert.ok(!app.requests.at(-1).tools.includes('web_search'))
  assert.equal(await readFile(file,'utf8'),config)
})

test('首轮原生中断前已经建立索引，继续时仍为同一线程',async t=>{
  const {api,post,body,job,index,send,key} = await setup(t)
  const stream = await post('ask',body)
  const events = []
  for await (const e of readEvents(stream.body)) {
    events.push(e)
    if (e.type==='ready') body.route=e.route
    if (e.type==='delta' && !body.previous) {
      const prior = await index()
      assert.ok(prior.threadId)
      body.previous = prior.threadId
      await api('control',{...job,action:'stop'})
    }
  }
  const done=events.at(-1)
  assert.equal(done.interrupted,true,JSON.stringify(done))
  const thread=body.previous
  delete body.previous
  body.revision=done.revision
  assert.equal((await index()).threadId,thread)
  assert.equal((await api('openChat',key)).messages.at(-1).stopped,true)
  await send('check work before continuing')
  assert.equal((await index()).threadId,thread)
  assert.equal((await post('control',{...job,action:'stop'})).status,409)
})

test('断流后可重新订阅，队列顺序执行一次，跨配置或过期操作被拒绝',async t=>{
  const {app,post,api,body,job,key} = await setup(t)
  const stream = await post('ask',body)
  for await (const e of readEvents(stream.body)) if(e.type==='delta') break
  assert.equal((await api('running',{profile:key.profile}))[0].runId,job.runId)
  assert.equal((await post('control',{...job,profile:'ocean',action:'stop'})).status,409)
  assert.equal((await post('watch',{...job,runId:randomUUID()})).status,409)
  assert.equal((await post('ask',body)).status,409)
  assert.equal((await post('deleteChat',key)).status,409)
  assert.equal((await post('archiveChat',key)).status,409)
  const busy=await api('batchChats',{profile:key.profile,action:'deleteChat',archived:false,items:[{id:key.id,native:true}]})
  assert.match(busy.results[0].error,/使用/)
  await api('control',{...job,action:'queue',text:'second'})
  await api('control',{...job,action:'queue',text:'remove me'})
  const replay = await post('watch',job)
  const events=[]
  for await (const e of readEvents(replay.body)) {
    events.push(e)
    if (e.type==='snapshot') {
      assert.equal(e.queue.length,2)
      await api('control',{...job,action:'remove',itemId:e.queue[1].id})
    }
  }
  assert.equal(events.at(-1).type,'done')
  assert.equal(events.at(-1).revision,2)
  assert.equal(events.filter(e=>e.type==='next').length,1)
  assert.equal(app.requests.length,2)
  assert.deepEqual((await api('openChat',key)).messages.filter(m=>m.role==='user').map(m=>m.text),['停止测试','second'])
})

test('模型多次调用分别统计、交接摘要保留旧线程及首问前约定，不改写 CLI 指令',async t=>{
  const payloads=[]
  const {api,app,body,index,send,key,home}=await setup(t,{respond(event){
    payloads.push(event.payload)
    if (event.n<=2) {
      const send = (method,data)=>{
        if(method==='response.completed') data.response.usage={input_tokens:20,output_tokens:6,total_tokens:26}
        event.send(method,data)
      }
      return toolAction({...event,send},'exec_command',{cmd:'pwd',login:false})
    }
  }})
  const file=join(home,'config.toml')
  await writeFile(file,'developer_instructions = "fixture-dev-rule"\n'+await readFile(file,'utf8'))
  const {policy,version}=await api('policy',{profile:'demo'})
  await api('policy',{profile:'demo',version,policy:{...policy,initial:'fixture-policy',auto:true,prepare:2,force:3}})
  const a=await send('first actual task')
  assert.equal(a.done.stats.calls,3)
  assert.equal(a.done.usage,78)
  assert.ok(JSON.stringify(payloads[0]).includes('fixture-dev-rule'))
  assert.ok(app.requests[0].text.indexOf('fixture-policy') < app.requests[0].text.indexOf('first actual task'))
  const original=await index()
  const b=await send('second actual task')
  const latest=await index()
  assert.equal(b.done.stats.segment,2)
  assert.equal(b.done.stats.calls,1)
  assert.deepEqual(latest.previous,[original.threadId])
  assert.notEqual(latest.threadId,original.threadId)
  assert.match(app.requests.at(-1).text,/历史摘要/)
  assert.match(app.requests.at(-1).text,/first actual task/)
  assert.doesNotMatch(JSON.stringify(payloads.at(-1).input),/function_call_output/)
  await app.restart()
  const reopened=await client(app)
  const recent=await reopened.api('openChat',{...key,recent:1})
  assert.equal(recent.moreHistory,true)
  assert.equal(recent.messages.length,2)
  const chat=await reopened.api('openChat',key)
  assert.deepEqual(recent.messages.map(m=>m.text),chat.messages.slice(-2).map(m=>m.text))
  assert.equal(chat.messages.filter(m=>m.handoff).length,1)
  assert.equal(chat.messages.length,4)
  assert.equal((await reopened.api('listChats',{profile:body.profile})).items.length,1)
  await reopened.api('archiveChat',key)
  assert.deepEqual((await reopened.api('listChats',{profile:body.profile})).items,[])
  const archive = {profile:body.profile,archived:true}
  assert.deepEqual((await reopened.api('listChats',archive)).items.map(c=>c.id),[key.id])
  const preview=await reopened.api('previewChat',{...key,archived:true})
  assert.equal(preview.messages.length,4)
  assert.equal(preview.messages.filter(m=>m.handoff).length,1)
  assert.match(preview.messages.find(m=>m.handoff).handoffNote.text,/历史摘要/)
  await reopened.api('restoreChat',key)
  assert.equal((await reopened.api('openChat',key)).messages.length,4)
  await reopened.api('deleteChat',key)
  assert.deepEqual((await reopened.api('listChats',{profile:body.profile})).items,[])
  assert.deepEqual((await reopened.api('listChats',archive)).items,[])
  await assert.rejects(index(),{code:'ENOENT'})
})

test('策略隔离和版本检查，Pirten 的本地权限可以独立设置',async t=>{
  const {app,api,post,home,body}=await setup(t)
  await mkdir(join(app.home,'.codex-pirten'))
  const initial=await api('policy',{profile:'pirten'})
  assert.equal(initial.policy.cliModels,true)
  assert.equal(initial.policy.auto,true)
  assert.equal(initial.policy.prepare,58)
  assert.equal(initial.policy.force,75)
  assert.equal('limit' in initial.policy,false)
  assert.equal('rotate' in initial.policy,false)
  assert.equal(initial.policy.disableApps,false)
  assert.equal(initial.policy.disableMcp,false)
  assert.equal(initial.policy.workspaceOnly,false)
  assert.equal(initial.policy.allowAgents,false)
  const changes={...initial.policy,allowAgents:true,cliModels:false,workspaceOnly:true,disableApps:true,disableMcp:false}
  await api('policy',{profile:'pirten',version:initial.version,policy:changes})
  assert.deepEqual((await api('policy',{profile:'pirten'})).policy,changes)
  assert.equal((await post('ask',{...body,profile:'pirten'})).status,409)
  const profile='demo'
  const current=await api('policy',{profile})
  assert.equal(current.policy.auto,false)
  const update={...current,profile,policy:{...current.policy,cliModels:true,promptLimit:1000}}
  assert.equal((await post('policy',{...update,policy:{force:55}})).status,400)
  await api('policy',update)
  assert.equal((await post('policy',update)).status,409)
  assert.equal((await stat(join(home,'web-policy.json'))).mode & 0o777,0o600)
  assert.equal((await post('ask',{...body,prompt:'a'.repeat(1001)})).status,400)
  assert.equal((await api('policy',{profile:'ocean'})).policy.promptLimit,64000)
  assert.equal((await post('models',{profile,preview:{url:app.address,confirmHost:new URL(app.address).host}})).status,400)
  assert.equal(app.requests.length,0)
})

test('运行中可单独调整交接次数，保留待答问题和当前线程，下一轮沿用新阈值',async t=>{
  const {api,post,body,job,send,index}=await setup(t,{respond(e){
    if (e.n===2) return toolAction(e,'request_user_input',{questions:[
      {header:'核对',id:'scope',question:'继续吗？',options:[
        {label:'是',description:'继续'},{label:'否',description:'暂停'}]}
    ]})
    return replyText(e,'已核对')
  }})
  const {profile}=body
  const initial=await api('policy',{profile})
  const {policy,version}=await api('policy',{profile,version:initial.version,
    policy:{...initial.policy,auto:true,keepAlive:60}})
  await send('第一轮')
  const {threadId}=await index()
  const stream=await post('ask',{...body,prompt:'确认后继续'})
  const events=[]
  for await (const event of readEvents(stream.body)) {
    events.push(event)
    if (event.kind!=='question') continue
    const update={profile,version,policy:{...policy,prepare:1,force:2}}
    assert.equal((await post('policy',{...update,policy:{...update.policy,allowAgents:true}})).status,409)
    assert.equal((await post('policy',{...update,policy:{...update.policy,prepare:2}})).status,400)
    const saved=await api('policy',update)
    assert.deepEqual(saved.policy,update.policy)
    assert.equal((await post('policy',update)).status,409)
    assert.deepEqual(await api('policy',{profile}),saved)
    await api('control',{...job,action:'answer',requestId:event.requestId,answers:['继续']})
  }
  assert.ok(events.some(e=>e.kind==='question'))
  assert.equal(events.find(e=>e.type==='status').fresh,false)
  assert.ok(events.some(e=>e.type==='usage' && e.stats.force===2 && e.stats.calls===2))
  const done=events.at(-1)
  assert.equal(done.type,'done')
  assert.equal(done.interrupted,false)
  assert.equal(done.stats.force,2)
  assert.equal((await index()).threadId,threadId)
  const next=await send('下一轮',{revision:done.revision})
  assert.equal(next.done.stats.segment,2)
  assert.deepEqual((await index()).previous,[threadId])
})

test('主动问题只允许普通文本问答，回答后不可重放',()=>{
  const events=[],replies=[]
  const approvals=new Approvals(e=>events.push(e),[])
  const send=isSecret=>approvals.request({method:'item/tool/requestUserInput',id:1,params:{
    itemId:'x',questions:[{id:'choice',question:'哪个目录？',isSecret,options:null}]
  }},value=>replies.push(value))
  send(true)
  assert.deepEqual(replies[0],{answers:{}})
  assert.equal(events.length,0)
  send(false)
  const id=events[0].requestId
  assert.throws(()=>approvals.decide(id,'accept'))
  approvals.answer(id,['workspace'])
  assert.deepEqual(replies[1],{answers:{choice:{answers:['workspace']}}})
  assert.throws(()=>approvals.answer(id,['again']))
  assert.equal(events.at(-1).type,'resolved')
})

test('旧版默认阈值升级到 75/99，保留自定义数值，保存时移除旧字段',async t=>{
  const {api,post,home}=await setup(t)
  const path=join(home,'web-policy.json')
  const profile='demo'
  const old={auto:true,prepare:60,rotate:75,limit:100,keepAlive:7,initial:'do work'}
  await writeFile(path,JSON.stringify(old))
  const {policy,version}=await api('policy',{profile})
  assert.deepEqual([policy.prepare,policy.force,policy.keepAlive,policy.initial],[75,99,7,'do work'])
  assert.equal('limit' in policy || 'rotate' in policy,false)
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),old)
  for (const thresholds of [{prepare:0},{prepare:99},{force:75},{force:74},{force:10001},{force:98.5}]) {
    assert.equal((await post('policy',{profile,version,policy:{...policy,...thresholds}})).status,400)
  }
  await api('policy',{profile,version,policy})
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),policy)
  await writeFile(path,JSON.stringify({...old,prepare:55,rotate:85}))
  const custom=(await api('policy',{profile})).policy
  assert.deepEqual([custom.prepare,custom.force],[55,85])
})

test('目标到第 99 次时等待工具收尾，无标记也能交接，恢复历史保留目标和最后一次工具结果',async t=>{
  const {api,app,send,index,key,home}=await setup(t,{respond(e){
    if(e.n===1) return replyText(e,'上次任务')
    if(e.n===2) return toolAction(e,'exec_command',{cmd:'pwd',login:false})
    if(e.n===3) return toolAction(e,'exec_command',{cmd:'sleep 0.2 && printf finished',login:false})
    if(e.payload.input.some(item=>item.role==='user' && JSON.stringify(item).includes('【网页强制交接】'))) {
      return replyText(e,'工作已验证。\n【目标完成】')
    }
    return replyText(e,'未提供标记')
  }})
  const profile=key.profile
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  await send('之前的工作')
  const saved=await index()
  Object.assign(saved.stats,{nativeCalls:97,calls:97,rotate:75,limit:100})
  await writeFile(join(home,'web-threads',key.id+'.json'),JSON.stringify(saved))
  const old=await api('openChat',key)
  assert.equal(old.stats.force,99)
  assert.equal('limit' in old.stats || 'rotate' in old.stats,false)
  const {events,done}=await send('继续核对工作',{goalLimit:3})
  const steps=events.filter(e=>e.type==='step' && e.step.status==='completed')
  assert.equal(steps.length,2)
  assert.equal(steps.at(-1).step.exitCode,0)
  const next=events.filter(e=>e.type==='next')
  assert.equal(next.length,1,JSON.stringify(next))
  assert.equal(next[0].end.stats.calls,99)
  assert.equal(next[0].end.stats.goal.state,'handoff')
  assert.equal(next[0].end.interrupted,false)
  assert.equal(done.stats.goal.used,1)
  assert.equal(done.stats.goal.state,'complete')
  assert.equal(done.stats.segment,2)
  assert.equal(done.stats.calls,1)
  assert.deepEqual((await index()).previous,[saved.threadId])
  assert.match(app.requests.at(-1).text,/继续核对工作/)
  const opened=await api('openChat',key)
  const before=opened.messages.at(-3)
  assert.equal(before.goalState,'handoff')
  assert.equal(before.stopped,undefined)
  assert.equal(before.steps.at(-1).status,'completed')
  assert.equal(opened.messages.at(-2).handoff,true)
})

const capped = {status:400,type:'error',error:{code:'invalid_request_error',type:'invalid_request_error',
  message:'本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）',detail:'private-relay-detail'}}

const noCompaction = {status:400,type:'error',error:{code:'invalid_request_error',type:'invalid_request_error',
  message:'本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）',detail:'private-relay-detail'}}

const sessionCallsLimit = {status:400,type:'error',repair_code:'session_calls_limit',repair_hint:'private-hint',
  error:{type:'invalid_request_error',code:'invalid_request_error',
    message:'GPT 本会话累计 API 调用次数已达 100 次上限。工具调用或重试都会分别计次。请新开会话继续，private-note。'}}

test('pirten 持续迭代收到 session_calls_limit 后保存工具结果，带原目标换线程并沿用剩余次数',async t=>{
  const {app,api,send,index,key}=await setup(t,{
    failure:({n})=>n===3 && sessionCallsLimit,
    respond(e) {
      if (e.n===1) return replyText(e,'第一阶段完成。\n【目标继续】')
      if (e.n===2) return toolAction(e,'exec_command',{cmd:'pwd',login:false})
      return replyText(e,'核对完成。\n【目标完成】')
    }
  },'pirten')
  const {events,done}=await send('分阶段检查工作区',{goalLimit:2,goalPersistent:true})
  const next=events.filter(e=>e.type==='next')
  assert.deepEqual(next.map(e=>e.goalStep),['continue','handoff'])
  const end=next[1].end
  assert.equal(end.stored,true)
  assert.equal(end.stats.sessionLimit,100)
  assert.deepEqual(end.stats.goal,{state:'handoff',used:1,limit:2,persistent:true})
  assert.deepEqual(done.stats.goal,{state:'complete',used:2,limit:2,persistent:true})
  assert.equal(done.stats.segment,2)
  assert.equal(done.stats.sessionLimit,undefined)
  assert.equal(app.requests.length,4)
  assert.match(app.requests[3].text,/历史摘要/)
  assert.match(app.requests[3].text,/分阶段检查工作区/)
  const saved=await index()
  assert.equal(saved.previous.length,1)
  const chat=await api('openChat',key)
  const prior=chat.messages.find(m=>m.goalState==='handoff')
  assert.equal(prior.sessionLimit,100)
  assert.equal(prior.steps[0].status,'completed')
  assert.doesNotMatch(JSON.stringify({events,chat,saved}),/private-hint|private-note|Codex 未完成回答/)
})

test('其他配置启用自动交接也不按 pirten 错误码续做或改写历史',async t=>{
  const {app,api,post,body,key,index}=await setup(t,{failure:()=>sessionCallsLimit})
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  const events=await Array.fromAsync(readEvents((await post('ask',{...body,goalLimit:2,goalPersistent:true})).body))
  assert.equal(events.at(-1).type,'error')
  assert.notEqual(events.at(-1).code,'sessionCallLimit')
  assert.ok(!events.some(e=>e.type==='next'))
  const chat=await api('openChat',key)
  assert.equal(handoffDue(chat),false)
  assert.equal((await index()).stats.sessionLimit,undefined)
  assert.equal(app.requests.length,1)
  assert.doesNotMatch(JSON.stringify({events,chat}),/private-hint|private-note|单会话调用上限|100 次调用上限/)
})

test('打开 pirten 旧索引时从错误码恢复单会话上限，不猜次数也不自动重发',async t=>{
  const {app,api,post,body,key,home,index}=await setup(t,{
    failure:()=>({...sessionCallsLimit,error:{...sessionCallsLimit.error,message:'private-note'}})
  },'pirten')
  const events=await Array.fromAsync(readEvents((await post('ask',body)).body))
  assert.equal(events.at(-1).code,'sessionCallLimit')
  const saved=await index()
  delete saved.stats.sessionLimit
  await writeFile(join(home,'web-threads',key.id+'.json'),JSON.stringify(saved))
  const chat=await api('openChat',key)
  assert.equal(chat.stats.sessionLimit,true)
  assert.equal(handoffDue(chat),true)
  assert.match(chat.messages.at(-1).error,/单会话调用上限/)
  assert.doesNotMatch(chat.messages.at(-1).error,/private-|100|true/)
  assert.equal((await index()).stats.sessionLimit,true)
  assert.equal(app.requests.length,1)
})

test('CLI 在工具执行后远程压缩被拒，目标带着摘要交接，保留执行记录和原续做预算',async t=>{
  const {app,api,send,index,home,key}=await setup(t,{
    failure:({payload})=>payload.input.some(item=>item.type==='compaction_trigger') && noCompaction,
    respond(e) {
      if (e.n!==1) return replyText(e,'核对通过。\n【目标完成】')
      const send=(type,data)=>{
        if (type==='response.completed') data.response.usage={input_tokens:246800,output_tokens:29,total_tokens:246829}
        e.send(type,data)
      }
      return toolAction({...e,send},'exec_command',{cmd:'pwd',login:false})
    }
  })
  // Select the CLI's remote compaction path, keeping the provider on loopback.
  const file=join(home,'config.toml')
  const config=(await readFile(file,'utf8')).replace('name = "Loopback"','name = "OpenAI"')
  await writeFile(file,'model_auto_compact_token_limit = 200000\n'+config)
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true,contextWarn:0,contextForce:0}})
  const {events,done}=await send('核对压缩前的工作',{goalLimit:1})
  const next=events.filter(e=>e.type==='next')
  assert.equal(next.length,1)
  assert.equal(next[0].end.stored,true)
  assert.equal(next[0].end.stats.calls,1)
  assert.equal(next[0].end.stats.compactionUnsupported,true)
  assert.equal(next[0].goalStep,'handoff')
  assert.deepEqual(done.stats.goal,{state:'complete',used:1,limit:1})
  assert.equal(done.stats.segment,2)
  assert.equal(done.stats.compactionUnsupported,undefined)
  assert.equal(app.requests.length,3)
  assert.match(app.requests[2].text,/历史摘要/)
  assert.match(app.requests[2].text,/核对压缩前的工作/)
  assert.match(app.requests[2].text,/避免重复执行/)
  assert.doesNotMatch(app.requests[2].text,/调用阈值|private-relay-detail/)
  const saved=await index()
  assert.equal(saved.previous.length,1)
  const chat=await api('openChat',key)
  assert.equal(chat.messages[1].steps[0].status,'completed')
  assert.equal(chat.messages[1].compactionUnsupported,true)
  assert.equal(chat.messages[1].goalState,'handoff')
  assert.equal(chat.messages[1].stopped,undefined)
  assert.equal(chat.messages[1].error,undefined)
  assert.equal(chat.messages[2].handoff,true)
  assert.equal(handoffDue(chat),false)
  assert.doesNotMatch(JSON.stringify({events,chat,saved}),/private-relay-detail|此前已完成的轮次|Codex 未完成回答/)
})

test('普通工具对话恢复旧版压缩失败记录后下次发送交接，关闭自动交接时目标不重发',async t=>{
  const {app,api,post,send,body,key,home,index}=await setup(t,{
    failure:({n})=>n!==2 && noCompaction,respond:e=>replyText(e,'已核对')
  })
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  const events=await Array.fromAsync(readEvents((await post('ask',body)).body))
  assert.equal(events.at(-1).code,'compactionUnsupported')
  assert.match(events.at(-1).message,/不支持上下文压缩/)
  assert.equal(app.requests.length,1)
  const saved=await index()
  assert.equal(saved.stats.compactionUnsupported,true)
  delete saved.stats.compactionUnsupported
  saved.starting=false
  await writeFile(join(home,'web-threads',key.id+'.json'),JSON.stringify(saved))
  const chat=await api('openChat',key)
  assert.match(chat.messages.at(-1).error,/不支持上下文压缩/)
  assert.equal(handoffDue(chat),true)
  assert.equal(handoffDue({...chat,mode:'chat'}),false)
  assert.equal((await api('openChat',key)).revision,chat.revision)
  Object.assign(body,{revision:chat.revision,route:chat.route})
  const {done}=await send('继续上一次的工作')
  assert.equal(done.stats.segment,2)
  assert.equal(done.stats.compactionUnsupported,undefined)
  const settings=await api('policy',{profile})
  await api('policy',{profile,version:settings.version,policy})
  const stopped=await Array.fromAsync(readEvents((await post('ask',{...body,goalLimit:3})).body))
  assert.equal(stopped.at(-1).code,'compactionUnsupported')
  assert.equal(handoffDue(await api('openChat',key)),false)
  assert.equal(app.requests.length,3)
})

for (const [unit,message] of [
  ['调用次数',capped.error.message],
  ['轮数','当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）'],
  ['轮数及计分说明','当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。']
]) test(`服务商先于本地估算报单会话${unit}上限时，目标保存已完成步骤并交接，仍受原续做预算限制`,async t=>{
  const {app,api,send,index,key}=await setup(t,{
    failure:({n})=>n===2 && {...capped,error:{...capped.error,message}},
    respond:e=>e.n===1 ? toolAction(e,'exec_command',{cmd:'pwd',login:false}) : replyText(e,'已核对工作区。\n【目标完成】')
  })
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  const {events,done}=await send('核对未完成的目标',{goalLimit:1})
  const next=events.filter(e=>e.type==='next')
  assert.equal(next.length,1)
  assert.equal(next[0].end.stats.sessionLimit,100)
  assert.equal(next[0].end.stats.calls,1)
  assert.equal(next[0].goalStep,'handoff')
  assert.equal(next[0].end.stored,true)
  assert.deepEqual(done.stats.goal,{state:'complete',used:1,limit:1})
  assert.equal(done.stats.segment,2)
  assert.equal(done.stats.sessionLimit,undefined)
  assert.equal(app.requests.length,3)
  assert.match(app.requests[2].text,/历史摘要/)
  assert.match(app.requests[2].text,/核对未完成的目标/)
  assert.match(app.requests[2].text,/避免重复执行/)
  const saved=await index()
  assert.equal(saved.previous.length,1)
  const chat=await api('openChat',key)
  assert.equal(chat.messages[1].steps[0].status,'completed')
  assert.equal(chat.messages[1].sessionLimit,100)
  assert.equal(chat.messages[1].goalState,'handoff')
  assert.equal(chat.messages[1].stopped,undefined)
  assert.equal(chat.messages[2].handoff,true)
  assert.doesNotMatch(JSON.stringify({events,chat,saved}),/private-relay-detail|本次请求不计分|历史助手轮数/)
})

test('普通任务仅提示单会话上限，下次发送再交接，关闭自动交接的目标也不重发',async t=>{
  const {app,api,post,body,key,send}=await setup(t,{
    failure:({n})=>n!==2 && capped,respond:e=>replyText(e,'已完成')
  })
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  const events=await Array.fromAsync(readEvents((await post('ask',body)).body))
  assert.equal(events.at(-1).code,'sessionCallLimit')
  assert.match(events.at(-1).message,/100 次调用上限/)
  assert.doesNotMatch(JSON.stringify(events),/private-relay-detail/)
  assert.equal(app.requests.length,1)
  const chat=await api('openChat',key)
  assert.match(chat.messages.at(-1).error,/100 次调用上限/)
  assert.equal(handoffDue(chat),true)
  Object.assign(body,{revision:chat.revision,route:chat.route})
  assert.equal((await send('手动继续')).done.stats.segment,2)
  const settings=await api('policy',{profile})
  await api('policy',{profile,version:settings.version,policy})
  const stopped=await Array.fromAsync(readEvents((await post('ask',{...body,goalLimit:2})).body))
  assert.equal(stopped.at(-1).code,'sessionCallLimit')
  assert.equal(app.requests.length,3)
})

test('新线程首个请求再次达到同一上限时停止，不耗尽整个目标预算',async t=>{
  const {app,api,post,body,key,index}=await setup(t,{failure:()=>capped})
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  const events=await Array.fromAsync(readEvents((await post('ask',{...body,goalLimit:5})).body))
  assert.equal(events.at(-1).code,'sessionCallLimit')
  assert.equal(events.filter(e=>e.type==='next').length,1)
  assert.equal(app.requests.length,2)
  assert.equal((await index()).previous.length,1)
})

test('剩余目标次数为零时，服务商的单会话上限不会触发额外请求',async t=>{
  const {app,api,send,key}=await setup(t,{
    failure:({n})=>n===2 && capped,respond:e=>replyText(e,'第一步完成。\n【目标继续】')
  })
  const {profile}=key
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  const {done}=await send('检查进度',{goalLimit:1})
  assert.deepEqual(done.stats.goal,{state:'limit',used:1,limit:1})
  assert.equal(done.stats.sessionLimit,100)
  assert.equal(app.requests.length,2)
})

test('目标前 74 次沿用原线程，75 次首次提醒，模型明确继续才提前交接',async t=>{
  const {api,app,send,key,home,index}=await setup(t,{respond(e){
    if(e.n===1) return replyText(e,'前一轮')
    if(e.n<4) return replyText(e,'已核对 '+e.n+'\n【目标继续】')
    if(e.n===4) return toolAction(e,'exec_command',{cmd:'pwd',login:false})
    if(e.n===5) return replyText(e,'开始收尾。\n【目标继续】')
    return replyText(e,'验证通过。\n【目标完成】')
  }})
  const profile=key.profile
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true}})
  await send('先前任务')
  const saved=await index()
  Object.assign(saved.stats,{nativeCalls:72,calls:72})
  await writeFile(join(home,'web-threads',key.id+'.json'),JSON.stringify(saved))
  const {events,done}=await send('执行新任务',{goalLimit:4})
  assert.deepEqual(events.filter(e=>e.type==='ready').map(e=>e.stats.calls),[72,73,74,0])
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.end.stats.calls),[73,74,76])
  assert.ok(app.requests.slice(0,4).every(r=>!r.text.includes(goalReminder)))
  assert.ok(app.requests[4].text.includes(goalReminder))
  assert.equal(done.stats.goal.state,'complete')
  assert.equal(done.stats.goal.used,3)
  assert.deepEqual((await index()).previous,[saved.threadId])
})

test('提醒后缺标记先在原线程核对，到强制阈值时已完成的目标不再续做',async t=>{
  const {api,app,send,key,index}=await setup(t,{respond(e){
    return replyText(e,e.n===1?'已提交检查':'验证通过。\n【目标完成】')
  }})
  const profile=key.profile
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true,prepare:1,force:2}})
  const {events,done}=await send('完成检查',{goalLimit:4})
  assert.equal(events.filter(e=>e.type==='next').length,1)
  assert.equal(events.find(e=>e.type==='next').goalStep,'review')
  assert.equal(app.requests.length,2)
  assert.equal(done.stats.calls,2)
  assert.equal(done.stats.goal.state,'complete')
  assert.equal((await index()).previous,undefined)
})

test('强制交接点用户仍可停止工具，停止后不会换线程续做',async t=>{
  const {api,post,app,job,body,key,index}=await setup(t,{respond(e){
    if (e.n<=2) return toolAction(e,'exec_command',{cmd:e.n===1?'pwd':'sleep 3',login:false})
    return replyText(e,'不应继续。\n【目标完成】')
  }})
  const profile=key.profile
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true,prepare:1,force:2}})
  const events=[]
  const res=await post('ask',{...body,prompt:'校验能否停止',goalLimit:2})
  let stopping=false
  for await (const event of readEvents(res.body)) {
    events.push(event)
    if (event.type==='step' && event.index===1 && event.step.status==='inProgress' && !stopping) {
      stopping=true
      await api('control',{...job,action:'stop'})
    }
  }
  assert.equal(stopping,true)
  assert.equal(events.at(-1).stats.goal.state,'stopped')
  assert.equal(events.at(-1).interrupted,true)
  assert.ok(!events.some(e=>e.type==='next'))
  assert.equal(app.requests.length,2)
  assert.equal((await index()).previous,undefined)
})

test('摘要长度受控，不保留原始工具输出、授权信息和常见密钥',()=>{
  const value=handoff([{role:'user',text:'first'}, {role:'assistant',text:'sk-abcdefghijklmnopqrst',steps:[
    {kind:'command',label:'pwd',status:'completed',aggregatedOutput:'raw-secret'}]},
    {role:'user',text:'x'.repeat(50000)}])
  assert.match(value,/first/)
  assert.ok(value.length<10000)
  assert.doesNotMatch(value,/raw-secret|sk-abcdef/)
})

test('即时补充使用原生当前轮，配置的保留时间内继续复用工具线程',async t=>{
  const {api,post,body,job,send,key}=await setup(t)
  const profile='demo'
  const {policy,version}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,keepAlive:30}})
  const events=[]
  const response=await post('ask',body)
  let sent=false
  for await (const e of readEvents(response.body)) {
    events.push(e)
    if(e.type==='ready') body.route=e.route
    if(e.type==='delta'&&!sent) {
      sent=true
      await api('control',{...job,action:'steer',text:'additional instruction'})
    }
  }
  assert.ok(events.some(e=>e.type==='steered'))
  assert.equal(events.at(-1).type,'done')
  assert.equal(events.at(-1).revision,1)
  body.revision=1
  const next=await send('next')
  assert.equal(next.events[0].fresh,false)
  for (const action of ['openChat','previewChat']) {
    const {messages}=await api(action,key)
    const inputs=messages.filter(m=>m.role==='user')
    assert.deepEqual(inputs.map(m=>m.text),['停止测试','additional instruction','next'])
    assert.equal(inputs[1].steer,true)
  }
})

test('仅聊天补充后停止，重开保留记录，恢复工具线程和交接时只导入已完成的问答',async t=>{
  const {api,post,app,body,job,key,send}=await setup(t)
  await send('原生起点')
  await send('已完成的问答',{mode:'chat'})
  const stream=await post('ask',{...body,mode:'chat'})
  let sent=false,done
  for await (const e of readEvents(stream.body)) {
    if (e.type==='delta' && !sent) {
      sent=true
      await api('control',{...job,action:'steer',text:'未完成的补充 · 停止测试'})
    }
    if (e.type==='steered') await api('control',{...job,action:'stop'})
    done=e
  }
  assert.equal(done.interrupted,true)
  assert.equal(done.stored,true)
  assert.equal(done.revision,3)
  const chat=await api('openChat',key)
  assert.equal(chat.messages.at(-1).stopped,true)
  assert.equal(chat.messages.at(-2).text,'未完成的补充 · 停止测试')
  assert.equal(chat.messages.at(-2).steer,true)
  assert.equal(chat.messages.at(-3).interim,true)
  body.revision=done.revision
  await send('回到工具线程')
  assert.match(app.requests.at(-1).text,/已完成的问答/)
  assert.doesNotMatch(app.requests.at(-1).text,/停止测试|未完成的补充/)
  assert.equal((await api('openChat',key)).messages.filter(m=>m.steer).length,1)
  await send('手动交接',{handoff:true})
  assert.match(app.requests.at(-1).text,/已完成的问答/)
  assert.doesNotMatch(app.requests.at(-1).text,/停止测试|未完成的补充/)
})

test('仅聊天补充后服务报错，保留本轮和队列草稿，重启后重试不重复导入失败内容',async t=>{
  const {api,post,job,body,key,app}=await setup(t,{failure:({n})=>n===2 &&
    {status:400,error:{type:'invalid_request_error',message:'private-relay-detail'}}})
  const events=[]
  const stream=await post('ask',{...body,mode:'chat'})
  for await (const event of readEvents(stream.body)) {
    if (event.type==='delta' && !events.some(e=>e.type==='delta')) {
      await api('control',{...job,action:'queue',text:'留在草稿'})
      await api('control',{...job,action:'steer',text:'出错前的补充'})
    }
    events.push(event)
  }
  const terminal=events.at(-1)
  assert.equal(terminal.type,'error')
  assert.equal(terminal.stored,true)
  assert.deepEqual(terminal.unsent,['留在草稿'])
  assert.equal(app.requests.length,2)
  const chat=newChat('demo')
  const active=beginTurn(chat,body.prompt)
  await runTurn(chat,active,()=>{},async()=>new Response(events.map(e=>JSON.stringify(e)).join('\n')).body)
  assert.equal(chat.revision,1)
  assert.equal(chat.stored,true)
  assert.equal(active.answer.error,terminal.message)
  await app.restart()
  const fresh=await client(app)
  const saved=await fresh.api('openChat',key)
  assert.equal(saved.messages.at(-2).text,'出错前的补充')
  assert.equal(saved.messages.at(-1).error,terminal.message)
  assert.doesNotMatch(JSON.stringify(saved),/private-relay-detail|留在草稿/)
  const retry=beginTurn(chat,'',true)
  assert.equal(chat.messages.filter(m=>m.steer).length,1)
  assert.equal(retry.request.prompt,body.prompt+'\n出错前的补充')
  const next=await fresh.post('ask',{...retry.request,...key})
  assert.equal((await Array.fromAsync(readEvents(next.body))).at(-1).type,'done')
  assert.deepEqual(app.requests.at(-1).text.match(/停止测试|出错前的补充/g),['停止测试','出错前的补充'])
  assert.deepEqual(app.requests.at(-1).replies,[])
})

test('前段回复修正后补充仍在原位置，任务结束后才返回的补充不误报成功',async()=>{
  const finished=Promise.withResolvers(),late=Promise.withResolvers()
  let publish
  const jobs=new Jobs({maxTasks:1,async ask(body,signal,emit,onPolicy) {
    publish=emit
    onPolicy({promptLimit:100,background:true})
    emit({type:'started'})
    await finished.promise
    emit({type:'done',stored:true,revision:1})
  },async follow(id,action,{text}) { if (text==='迟到') await late.promise },
  async prior(){return []}})
  const chat=newChat('demo')
  const active=beginTurn(chat,'检查')
  const {id,profile,runId}=active.request
  const key={id,profile,runId}
  const events=[],replay=[]
  const running=jobs.start(active.request,active.controller.signal,event=>events.push(event))
  const steer=text=>jobs.control({...key,action:'steer',text})
  publish({type:'delta',text:'较长的最初回复'})
  await steer('补充一')
  publish({type:'delta',text:'\n\n第二段'})
  await steer('补充二')
  publish({type:'delta',text:'\n\n第三段'})
  publish({type:'replace',text:'好\n\n第二段\n\n第三段',previousEnd:7})
  const watch=jobs.watch(key,active.controller.signal,event=>replay.push(event))
  const pending=steer('迟到')
  finished.resolve()
  await Promise.all([running,watch])
  late.resolve()
  await assert.rejects(pending,/本轮已结束/)
  const expected=['检查','好','补充一','第二段','补充二','第三段']
  for (const stream of [events,replay]) {
    await runTurn(chat,active,()=>{},async()=>new Response(stream.map(e=>JSON.stringify(e)).join('\n')).body)
    assert.deepEqual(chat.messages.map(m=>m.text),expected)
  }
})

test('真实 CLI 提问可以经网页回答，回复仅用于该问题', async t=>{
  const payloads=[]
  const {post,api,body,job}=await setup(t,{respond(event){
    payloads.push(event.payload)
    if(event.n===1) return toolAction(event,'request_user_input',{questions:[
      {header:'Scope',id:'scope',question:'Which option?',options:[
        {label:'Left',description:'First'},{label:'Right',description:'Second'}]}
    ]})
  }})
  const response=await post('ask',{...body,prompt:'ask me'})
  const events=[]
  for await (const e of readEvents(response.body)) {
    events.push(e)
    if(e.kind==='question') {
      const action={...job,action:'answer',requestId:e.requestId,answers:['my-choice']}
      await api('control',action)
      assert.equal((await post('control',action)).status,409)
    }
  }
  assert.equal(events.at(-1).type,'done')
  assert.ok(events.some(e=>e.kind==='question'))
  assert.match(JSON.stringify(payloads[1].input),/my-choice/)
})

test('手动交接仅聊天不会转发全部历史，服务重启后仍使用简短上下文',async t=>{
  const {app,send,body,key}=await setup(t)
  body.mode='chat'
  for (let i=0;i<6;i++) await send('text-'+i+'-'+String(i).repeat(2000))
  await send('please continue',{handoff:true})
  assert.equal(app.requests.at(-1).replies.length,0)
  assert.match(app.requests.at(-1).text,/历史摘要/)
  assert.doesNotMatch(app.requests.at(-1).text,/1111{1000}/)
  await app.restart()
  const {api,post}=await client(app)
  assert.equal((await api('openChat',key)).messages.length,14)
  const events=await Array.fromAsync(readEvents((await post('ask',{...body,prompt:'next'})).body))
  assert.equal(events.at(-1).type,'done')
  assert.match(app.requests.at(-1).text,/历史摘要/)
  assert.equal(app.requests.at(-1).replies.length,0)
})

test('确有剩余工作的长任务在工具完成后仅自动续接一次', async t=>{
  const {api,app,send,index} = await setup(t,{respond(e){
    if (e.n===1 || e.n===3) return toolAction(e,'exec_command',{cmd:'pwd',login:false})
    return replyText(e,'已检查，下一步验证。\n【交接后继续】')
  }})
  const {policy,version}=await api('policy',{profile:'demo'})
  await api('policy',{profile:'demo',version,policy:{...policy,auto:true,prepare:1,force:2}})
  const {events}=await send('continue work')
  assert.equal(events.filter(e=>e.type==='next').length,1,JSON.stringify(events.map(e=>e.type)))
  assert.equal(app.requests.length,4)
  assert.match(app.requests[2].text,/网页自动交接/)
  assert.equal((await index()).previous.length,1)
})

test('手动目标在两个安全点连续交接，完成即停，不影响下一条普通消息',async t=>{
  const {api,app,send,index,key}=await setup(t,{respond(e){
    if ([1,3].includes(e.n)) return toolAction(e,'exec_command',{cmd:'pwd',login:false})
    if (e.n===2) return replyText(e,'已完成第一步。\n【目标继续】')
    if (e.n===4) return replyText(e,'已完成第二步。\n【交接后继续】')
    if (e.n===5) return replyText(e,'确认三步均通过。\n【目标完成】')
    return replyText(e,'普通回答。\n【目标继续】')
  }})
  const {policy,version}=await api('policy',{profile:key.profile})
  // Cross the threshold on the reply. A reminder sent during a fast pwd
  // can reach the CLI after the next request has already started.
  await api('policy',{profile:key.profile,version,policy:{...policy,auto:true,prepare:2,force:5}})
  const {events,done}=await send('执行三步验证',{goalLimit:4})
  assert.deepEqual(done.stats.goal,{state:'complete',used:2,limit:4})
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.end.stats.calls),[2,2])
  assert.equal(events.filter(e=>e.type==='ready' && e.rotated).length,2)
  assert.equal((await index()).previous.length,2)
  assert.equal(app.requests.length,5)
  assert.match(app.requests[0].text,/网页目标模式/)
  assert.match(app.requests[4].text,/执行三步验证/)
  const opened=await api('openChat',key)
  assert.equal(opened.messages[0].text,'执行三步验证')
  assert.equal(opened.messages.at(-1).text,'确认三步均通过。')
  assert.equal(opened.messages.filter(m=>m.goalStep).length,2)
  assert.equal(opened.stats.goal.state,'complete')
  const ordinary=await send('正常问题')
  assert.equal(ordinary.done.stats.goal,undefined)
  assert.equal(app.requests.length,6)
})

test('目标未到交接点时原线程续做，缺状态只核对一次，受阻或达到上限即停',async t=>{
  const replies=['阶段一\n【目标继续】','请指定目录\n【目标受阻】','待核对','仍不明确','阶段二\n【目标继续】','阶段三\n【目标继续】']
  const {app,send,index,post,body}=await setup(t,{respond:e=>replyText(e,replies[e.n-1] || '多余请求')})
  for (const goalLimit of [0,1.5,101,'8']) assert.equal((await post('ask',{...body,goalLimit})).status,400)
  assert.equal((await post('ask',{...body,mode:'chat',goalLimit:2})).status,400)
  assert.equal((await send('先执行',{goalLimit:3})).done.stats.goal.state,'blocked')
  assert.equal((await send('核实进度',{goalLimit:3})).done.stats.goal.state,'unclear')
  assert.match(app.requests[3].text,/网页目标核对/)
  assert.equal((await send('继续任务',{goalLimit:1})).done.stats.goal.state,'limit')
  assert.equal((await index()).previous,undefined)
  assert.equal(app.requests.length,6)
})

test('独立分析使用指定模型及强度，建议交回原会话，历史可重开，普通追问不继承',async t=>{
  const replies=['暂时受阻\n【目标受阻】','检查触控边界。\n【建议继续】','完成修复\n【目标完成】','已核实。\n【确认完成】','普通问答']
  let reasoning
  const {app,send,api,key,post,body}=await setup(t,{respond:e=>{
    if (e.n===2) reasoning=e.payload.reasoning?.effort
    return replyText(e,replies[e.n-1] || '多余请求')
  }})
  for (const extra of [{goalPersistent:true},{goalPersistent:'true',goalLimit:2},{goalPersistent:true,goalLimit:2,mode:'chat'}]) {
    assert.equal((await post('ask',{...body,...extra})).status,400)
  }
  const {version,timeoutMinutes}=await api('iteration')
  assert.equal(timeoutMinutes,30)
  const {providers,provider}=await api('settings',{profile:'ocean'})
  const settings={version,profile:'ocean',model:'reviewer',effort:'high',prompt:'侧重交互体验',route:providers.find(p=>p.id===provider).route,confirmed:true}
  for (const value of [0,-1,1.5,181,'30',null]) {
    assert.equal((await post('iteration',{...settings,timeoutMinutes:value})).status,400)
  }
  settings.timeoutMinutes=45
  assert.equal((await post('iteration',{...settings,confirmed:false})).status,400)
  assert.equal((await post('iteration',{...settings,effort:'invalid'})).status,400)
  assert.equal((await post('iteration',{...settings,route:'0'.repeat(64)})).status,409)
  await api('iteration',settings)
  assert.equal((await post('iteration',settings)).status,409)
  const {events,done}=await send('优化操作手感',{goalLimit:3,goalPersistent:true})
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.goalStep),['suggestion'])
  assert.equal(done.stats.goal.state,'complete')
  assert.equal(done.stats.goal.used,1)
  assert.equal(reasoning,'high')
  assert.deepEqual(app.requests.map(r=>r.profile),['demo','ocean','demo','ocean'])
  assert.equal(app.requests[1].model,'reviewer')
  assert.match(app.requests[1].text,/侧重交互体验/)
  assert.match(app.requests[1].text,/只读检查/)
  assert.match(app.requests[1].text,/暂时受阻/)
  assert.doesNotMatch(app.requests[1].text,/【网页目标模式】/)
  assert.match(app.requests[2].text,/检查触控边界/)
  assert.match(app.requests[3].text,/检查触控边界/)
  assert.equal((await api('listChats',{profile:'ocean'})).items.length,0)
  assert.equal((await send('普通追问')).done.stats.goal,undefined)
  const chat=await api('openChat',key)
  assert.deepEqual(chat.messages.filter(m=>m.analysis).map(m=>m.analysis.text),['检查触控边界。','已核实。'])
  assert.equal(app.requests.length,5)
  const log=join(app.home,'.codex-demo','web-analyses',key.id+'.json')
  assert.equal((await stat(log)).mode&0o777,0o600)
  await app.restart()
  const fresh=await client(app)
  assert.equal((await fresh.api('iteration')).model,'reviewer')
  assert.equal((await fresh.api('iteration')).timeoutMinutes,45)
  assert.equal((await fresh.api('previewChat',key)).messages[1].analysis.text,'检查触控边界。')
  await fresh.api('deleteChat',{...key,native:true})
  await assert.rejects(stat(log),{code:'ENOENT'})
})

test('外部等待交给单轮分析，跨线程交接保留建议和预算，继续不触发分析',async t=>{
  const replies=['等待数据。\n【目标等待 4320分钟】','尝试历史验证。\n【建议继续】','【目标继续】已用历史样本复现实验。','验证完成。\n【目标完成】']
  const {app,send,api,key,index}=await setup(t,{respond:e=>replyText(e,replies[e.n-1] || '多余请求')})
  const {policy,version}=await api('policy',{profile:key.profile})
  await api('policy',{profile:key.profile,version,policy:{...policy,auto:true,prepare:1,force:10}})
  const {events,done}=await send('优化现有数据分析',{goalLimit:2,goalPersistent:true})
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.goalStep),['suggestion','continue'])
  assert.deepEqual(done.stats.goal,{state:'complete',used:2,limit:2,persistent:true})
  assert.ok((await index()).previous.length)
  assert.match(app.requests[1].text,/持续迭代分析/)
  assert.match(app.requests[2].text,/尝试历史验证/)
  assert.match(app.requests[2].text,/优化现有数据分析/)
  assert.ok(events.some(e=>e.type==='replace' && e.text==='已用历史样本复现实验。'))
  assert.equal(app.requests.length,4)
})

test('分析无法继续与格式错误分别结束，不冒充完成、不额外请求',async t=>{
  const replies=['无数据\n【目标受阻】','缺少独立数据\n【无可行方向】','完成\n【目标完成】','无法判断']
  const {app,send,api,key}=await setup(t,{respond:e=>replyText(e,replies[e.n-1] || '多余请求')})
  const options={goalLimit:10,goalPersistent:true}
  assert.equal((await send('任务一',options)).done.stats.goal.state,'blocked')
  const {done}=await send('任务二',options)
  assert.equal(done.stats.goal.state,'error')
  assert.match(done.stats.goal.analysis.text,/结论/)
  const chat=await api('openChat',key)
  assert.equal(chat.messages.at(-1).analysis.state,'error')
  assert.equal(app.requests.length,4)
})

test('临时故障重试到期后等空位，只续做一次，等待不占名额也不消耗次数',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const busy=Promise.withResolvers(),waiting=Promise.withResolvers(),calls=[]
  const jobs=new Jobs({maxTasks:1,async ask(body,signal,emit,onPolicy,goal) {
    onPolicy({promptLimit:1000,background:true})
    emit({type:'ready',route:'demo'})
    emit({type:'started'})
    if (!goal) await busy.promise
    else calls.push(body.prompt)
    const answer=body.revision?goalAnswer('已完成\n【目标完成】'):{state:'wait',retry:'unavailable',text:''}
    emit({type:'done',stored:true,revision:body.revision+1,stats:{goal:goal?.finish(answer)}})
  }})
  const body={id:randomUUID(),profile:'demo',model:'',effort:'',revision:0,route:'',mode:'ask',prompt:'验证',goalLimit:1,goalPersistent:true}
  const events=[]
  const running=jobs.start(body,new AbortController().signal,e=>{
    events.push(e)
    if (e.goal?.state==='wait') waiting.resolve()
  })
  await waiting.promise
  assert.equal(jobs.available,1)
  assert.equal(jobs.dashboard().active[0].state,'waiting')
  assert.equal(jobs.dashboard().active[0].goal.resumeAt,300000)
  t.mock.timers.tick(299999)
  assert.equal(jobs.list({profile:'demo'})[0].goal.used,0)
  const other=jobs.start({...body,id:randomUUID(),goalLimit:undefined,goalPersistent:undefined},new AbortController().signal,()=>{})
  t.mock.timers.tick(1)
  assert.equal(jobs.dashboard().active[0].activity,'等待执行名额')
  assert.deepEqual(calls,['验证'])
  busy.resolve()
  await Promise.all([other,running])
  t.mock.timers.tick(600000)
  assert.equal(calls.length,2)
  assert.match(calls[1],/网页目标重试/)
  assert.equal(events.find(e=>e.type==='next').goalStep,'retry')
  assert.deepEqual(events.at(-1).stats.goal,{state:'complete',used:1,limit:1,persistent:true})
})

test('等待时断线重连保留历史，补充立即唤醒，等待用户答复沿用原目标', {timeout:30000},async t=>{
  const replies=['有进展\n【目标继续】','需要环境信息\n【等待用户】','请选择\n【等待用户】','已核对\n【目标完成】','复核完成\n【确认完成】']
  const {app,post,api,body,job,key}=await setup(t,{respond:e=>replyText(e,replies[e.n-1])})
  const initial=await post('ask',{...body,goalLimit:2,goalPersistent:true})
  for await (const e of readEvents(initial.body)) if (e.goal?.state==='input') break
  const [active]=await api('running',{profile:key.profile})
  assert.equal(active.goal.state,'input')
  assert.equal(active.goal.resumeAt,undefined)
  assert.equal((await api('tasks')).occupied,0)
  assert.equal((await post('deleteChat',key)).status,409)
  const stream=await post('watch',job)
  const events=[]
  for await (const e of readEvents(stream.body)) {
    events.push(e)
    if (e.type==='snapshot') {
      assert.deepEqual(e.prior.map(m=>m.text),[body.prompt,'有进展'])
      assert.equal(e.text,'需要环境信息')
      assert.equal(e.goal.resumeAt,active.goal.resumeAt)
    }
    if (e.type==='activity' && e.goal?.state==='input' && app.requests.length===2) {
      assert.match(e.status,/等待你的答复/)
      assert.equal(app.requests.length,2)
      await api('control',{...job,action:'steer',text:'条件已改变'})
    } else if (e.type==='activity' && e.goal?.state==='input') {
      assert.equal((await api('tasks')).active[0].state,'approval')
      assert.equal(app.requests.length,3)
      await api('control',{...job,action:'queue',text:'选择第一项'})
    }
  }
  assert.equal(events.at(-1).stats.goal.state,'complete')
  assert.equal(events.at(-1).stats.goal.used,1)
  assert.deepEqual(events.filter(e=>e.type==='next' && !e.goalStep).map(e=>e.prompt),['条件已改变','选择第一项'])
  assert.equal(app.requests.length,5)
  const chat=await api('openChat',key)
  assert.deepEqual(chat.messages.slice(-5).map(m=>m.text),['需要环境信息','条件已改变','请选择','选择第一项','已核对'])
})

test('持续目标等待答复期间修改提醒次数，唤醒时按新次数交接',{timeout:30000},async t=>{
  const replies=['等确认\n【等待用户】','已完成\n【目标完成】','复核完成\n【确认完成】']
  const {api,post,body,job}=await setup(t,{respond:e=>replyText(e,replies[e.n-1])})
  const {profile}=body
  const initial=await api('policy',{profile})
  const {policy,version}=await api('policy',{profile,version:initial.version,policy:{...initial.policy,auto:true}})
  const stream=await post('ask',{...body,goalLimit:1,goalPersistent:true})
  const events=[]
  for await (const e of readEvents(stream.body)) {
    events.push(e)
    if (e.goal?.state==='input') {
      await api('policy',{profile,version,policy:{...policy,prepare:1,force:10}})
      await api('control',{...job,action:'queue',text:'继续'})
    }
  }
  assert.equal(events.find(e=>e.type==='next').end.stats.force,10)
  assert.equal(events.at(-1).stats.segment,2)
  assert.equal(events.at(-1).stats.goal.state,'complete')
})

test('等待用户时停止立即结束，不启动额外调用',{timeout:20000},async t=>{
  const {app,post,api,body,job}=await setup(t,{respond:e=>replyText(e,'需要环境信息\n【等待用户】')})
  const stream=await post('ask',{...body,goalLimit:1,goalPersistent:true})
  const events=[]
  for await (const e of readEvents(stream.body)) {
    events.push(e)
    if (e.goal?.state==='input') await api('control',{...job,action:'stop'})
  }
  assert.equal(events.at(-1).interrupted,true)
  assert.deepEqual(events.at(-1).stats.goal,{state:'stopped',used:0,limit:1,persistent:true})
  assert.equal(app.requests.length,1)
  assert.equal((await api('tasks')).active.length,0)
})

test('目标续做中断开网页可重新订阅，主动停止后不会发起新一轮',async t=>{
  const {app,post,api,job,body,key}=await setup(t,{respond:e=>{
    if (e.n===1) return replyText(e,'第一阶段结束。\n【目标继续】')
  }})
  const initial=await post('ask',{...body,goalLimit:5})
  for await (const event of readEvents(initial.body)) if (event.type==='next') break
  const [running]=await api('running',{profile:key.profile})
  assert.deepEqual(running.goal,{state:'running',used:1,limit:5})
  const stream=await post('watch',job)
  const events=[]
  let stopping=false
  for await (const event of readEvents(stream.body)) {
    events.push(event)
    if (!stopping && ['delta','replace'].includes(event.type) && event.text) {
      stopping=true
      await api('control',{...job,action:'stop'})
    }
  }
  assert.equal(events[0].goalStep,'continue')
  assert.equal(events.at(-1).stats.goal.state,'stopped')
  assert.equal(events.at(-1).interrupted,true)
  assert.equal(app.requests.length,2)
  assert.deepEqual(await api('running',{profile:key.profile}),[])
})

test('连续三次进展重复时暂停目标，普通提问不会自动接着做',async t=>{
  const {app,send}=await setup(t,{respond:e=>replyText(e,'重复阶段。\n【目标继续】')})
  const {done}=await send('检查任务',{goalLimit:10})
  assert.equal(done.stats.goal.state,'stalled')
  assert.equal(app.requests.length,3)
  assert.equal((await send('普通提问')).done.stats.goal,undefined)
  assert.equal(app.requests.length,4)
})

test('Pirten 可使用按需审批和增强访问，子代理与获取模型方式按策略生效',async t=>{
  const {app,api,post,send,home,body}=await setup(t)
  const profile='pirten'
  const target=join(app.home,'.codex-pirten')
  await mkdir(target)
  const config=await readFile(join(home,'config.toml'),'utf8')
  await writeFile(join(target,'config.toml'),config)
  const folder=join(app.home,'public-project')
  await mkdir(folder)
  const {project}=await api('project',{path:folder})
  const projectId=project.id
  const preview={url:app.address+'/demo/v1',confirmHost:new URL(app.address).host}
  assert.equal((await post('models',{profile,preview})).status,400)
  const first=await send('first question',{profile,mode:'ask',projectId})
  assert.equal(first.events.find(e=>e.type==='ready').mode,'ask')
  assert.ok(app.requests[0].tools.includes('permissions'))
  assert.match(app.requests[0].text,/不要查看、输出或更改密钥/)
  assert.ok(!app.requests[0].tools.some(name=>/spawn_agent|multi_agent/.test(name)))
  assert.equal((await post('ask',{...body,profile,mode:'enhanced',projectId})).status,400)
  const enhancedRoute=(await api('defaults',{profile,projectId})).connection.route
  const next=await send('continue',{profile,mode:'enhanced',projectId,enhancedRoute})
  assert.equal(next.events.find(e=>e.type==='ready').restored,'native')
  const {policy,version}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,cliModels:false,allowAgents:true}})
  assert.equal((await api('models',{profile})).source,'gateway')
  assert.equal((await api('models',{profile,preview})).source,'gateway')
  await send('new thread',{profile,mode:'workspace',projectId,handoff:true})
  assert.doesNotMatch(app.requests.at(-1).text,/Never delegate|不要委派子代理/)
})

test('CLI 的 MCP 服务可以独立于插件禁用，兼容旧版合并选项',async t=>{
  const {app,api,send,home}=await setup(t)
  const profile='pirten'
  const target=join(app.home,'.codex-pirten')
  await mkdir(target)
  const marker=join(target,'mcp-was-started')
  const config=await readFile(join(home,'config.toml'),'utf8')
  await writeFile(join(target,'config.toml'),config+'\n[mcp_servers.sample]\ncommand = "/usr/bin/touch"\nargs = ['+JSON.stringify(marker)+']\n')
  await writeFile(join(target,'web-policy.json'),JSON.stringify({disableApps:true}))
  const legacy=await api('policy',{profile})
  assert.equal(legacy.policy.disableMcp,true)
  const saved=await api('policy',{profile,version:legacy.version,policy:{...legacy.policy,disableApps:false}})
  await send('test isolated MCP',{profile,mode:'ask'})
  await assert.rejects(stat(marker),{code:'ENOENT'})
  await api('policy',{profile,version:saved.version,policy:{...saved.policy,disableApps:true,disableMcp:false}})
  await send('use CLI MCP',{profile,mode:'ask',handoff:true})
  assert.ok((await stat(marker)).isFile())
})

test('上下文先于调用次数到达阈值，下一次发送时交接，可只读最近一段',async t=>{
  const {send,api,key}=await setup(t,{respond:e=>{
    const send=(type,data)=>{
      if (type==='response.completed') data.response.usage={input_tokens:90000,output_tokens:50,total_tokens:90050}
      e.send(type,data)
    }
    return replyText({...e,send},'已核验')
  }})
  const profile=key.profile
  const {version,policy}=await api('policy',{profile})
  await api('policy',{profile,version,policy:{...policy,auto:true,contextWarn:1,contextForce:2}})
  const first=await send('第一次核验')
  assert.ok(first.done.stats.context>=2)
  assert.equal(first.done.stats.contextDue,true)
  assert.ok(handoffDue({stats:first.done.stats,mode:'ask'}))
  const second=await send('第二次核验')
  assert.equal(second.done.stats.segment,2)
  const recent=await api('openChat',{...key,recent:1})
  assert.equal(recent.moreHistory,true)
  assert.equal(recent.messages[0].text,'第二次核验')
  assert.equal((await api('openChat',key)).messages.length,4)
})

test('交接后只读更早的记录，运行中和完成后都能分页，不重发也不修改当前轮次',async t=>{
  const {api,post,send,key,body,job,app,index}=await setup(t,{respond:e=>{
    if(e.n===4) return toolAction(e,'request_user_input',{questions:[
      {header:'Scope',id:'scope',question:'是否继续？',options:[
        {label:'是',description:'继续'},{label:'否',description:'暂停'}]}
    ]})
    return replyText(e,'结果 '+e.n)
  }})
  await send('第一段')
  await send('第二段',{handoff:true})
  await send('第三段',{handoff:true})
  const projected=await api('openChat',{...key,recent:1})
  const earlier=cursor=>api('earlier',{...key,cursor,recent:1})
  assert.deepEqual(projected.historyCursor,{before:2})
  const middle=await earlier(projected.historyCursor)
  assert.deepEqual(middle.messages.map(m=>m.text),['第二段','结果 2'])
  assert.deepEqual(middle.historyCursor,{before:1})
  assert.equal((await post('earlier',{...key,cursor:{before:4}})).status,409)
  const stream=await post('ask',{...body,prompt:'第四段',handoff:true})
  const events=readEvents(stream.body)
  let pending
  for (;;) {
    const {value,done}=await events.next()
    assert.ok(!done,'应等待用户补充信息')
    if(value.kind==='question') {pending=value;break}
  }
  const watch=await post('watch',{...job,recent:1})
  const reader=readEvents(watch.body)
  const snapshot=(await reader.next()).value
  await reader.return()
  assert.equal(snapshot.moreHistory,true)
  assert.deepEqual(snapshot.historyCursor,{before:3})
  const before=await index()
  const recent=await earlier(snapshot.historyCursor)
  assert.equal(recent.messages[0].text,'第三段')
  const rest=await api('earlier',{...key,cursor:recent.historyCursor})
  assert.equal(rest.moreHistory,false)
  assert.deepEqual(rest.messages.map(m=>m.text),['第一段','结果 1','第二段','结果 2'])
  assert.deepEqual(await index(),before)
  assert.equal(app.requests.length,4)
  await api('control',{...job,action:'answer',requestId:pending.requestId,answers:['是']})
  assert.equal((await Array.fromAsync(events)).at(-1).type,'done')
  assert.equal(app.requests.length,5)
  assert.deepEqual((await api('openChat',key)).messages.filter(m=>m.role==='user').map(m=>m.text),['第一段','第二段','第三段','第四段'])
})

test('无沙箱主任务的分析可读项目外相关文件，工具调用不占主任务续做次数',{timeout:40000},async t=>{
  let observed
  const {app,send,api,key}=await setup(t,{respond:e=>{
    if (e.n===1) return replyText(e,'实现已就绪。\n【目标完成】')
    if (e.n===2) return toolAction(e,'exec_command',{cmd:'cat "'+file+'"',login:false})
    observed=e.payload.input.find(item=>item.type==='function_call_output')?.output
    return replyText(e,'已检查。\n【确认完成】')
  }})
  const file=join(app.home,'outside.txt')
  await writeFile(file,'iteration-proof')
  const project=join(app.home,'project')
  await mkdir(project)
  const projectId=(await api('project',{path:project})).project.id
  const fullRoute=(await api('defaults',{profile:key.profile,projectId})).connection.route
  const {done}=await send('检查项目外的验证记录',{mode:'full',fullRoute,projectId,goalPersistent:true,goalLimit:2})
  assert.equal(done.stats.goal.state,'complete',JSON.stringify(done.stats.goal))
  assert.equal(done.stats.goal.used,0)
  assert.match(String(observed),/iteration-proof/)
  assert.equal(app.requests.length,3)
  assert.equal((await api('listChats',{profile:key.profile})).items.length,1)
})

test('独立分析中停止会取消临时会话，保留主模型答复，不再自动续做',{timeout:30000},async t=>{
  const {app,post,api,body,job,key}=await setup(t,{respond:e=>{
    if (e.n===1) return replyText(e,'已提交结果。\n【目标完成】')
  }})
  const stream=await post('ask',{...body,goalLimit:10,goalPersistent:true})
  let end
  for await (const e of readEvents(stream.body)) {
    if (e.type==='activity' && e.status.startsWith('正在分析 ·')) await api('control',{...job,action:'stop'})
    end=e
  }
  assert.equal(end.stats.goal.state,'stopped')
  assert.ok(end.interrupted)
  assert.equal(end.stats.goal.used,0)
  assert.ok(app.requests.length<=2)
  assert.equal((await api('openChat',key)).messages.at(-1).text,'已提交结果。')
  assert.equal((await api('tasks')).occupied,0)
})

test('分析时的用户补充优先交给主模型，不转发失效建议，不占自动续做次数',{timeout:30000},async t=>{
  const replies=['实现完成。\n【目标完成】','旧建议仅供测试。\n【建议继续】','已核实补充。\n【目标完成】','无需进一步处理。\n【确认完成】']
  const {app,api,post,body,job}=await setup(t,{respond:e=>replyText(e,replies[e.n-1] || '多余请求')})
  const stream=await post('ask',{...body,goalLimit:4,goalPersistent:true})
  let queued=false,end
  for await (const e of readEvents(stream.body)) {
    if (!queued && e.phase==='analysis') {
      queued=true
      await api('control',{...job,action:'steer',text:'改为先核实数据来源'})
    }
    end=e
  }
  assert.equal(end.stats.goal.state,'complete')
  assert.equal(end.stats.goal.used,0)
  assert.match(app.requests[2].text,/改为先核实数据来源/)
  assert.doesNotMatch(app.requests[2].text,/旧建议仅供测试/)
  assert.match(app.requests[3].text,/改为先核实数据来源/)
  assert.equal(app.requests.length,4)
})

test('启动后改变分析配置不向新连接发出历史内容',{timeout:30000},async t=>{
  const {app,api,post,body,job}=await setup(t,{respond:e=>replyText(e,e.n===1?'需要答复。\n【等待用户】':'核对完成。\n【目标完成】')})
  const stream=await post('ask',{...body,goalLimit:4,goalPersistent:true})
  let end
  for await (const e of readEvents(stream.body)) {
    if (e.type==='activity' && e.goal?.state==='input') {
      const {version,prompt}=await api('iteration')
      const {providers,provider}=await api('settings',{profile:'ocean'})
      await api('iteration',{version,profile:'ocean',model:'new-model',effort:'high',prompt,route:providers.find(p=>p.id===provider).route,confirmed:true})
      await api('control',{...job,action:'queue',text:'继续'})
    }
    end=e
  }
  assert.equal(end.stats.goal.state,'error')
  assert.match(end.stats.goal.analysis.text,/设置已变化/)
  assert.deepEqual(app.requests.map(r=>r.profile),['demo','demo'])
})

test('分析服务报错保留主模型答复，任务记为失败，不发送下一轮',async t=>{
  const {app,send,api,key}=await setup(t,{
    respond:e=>replyText(e,'已完成初版。\n【目标完成】'),
    failure:({n})=>n===2 && {status:400,error:{type:'invalid_request_error',message:'private-analysis-detail'}}
  })
  const {done}=await send('核对交付',{goalLimit:10,goalPersistent:true})
  assert.equal(done.stats.goal.state,'error')
  assert.equal(done.stats.goal.used,0)
  assert.doesNotMatch(done.stats.goal.analysis.text,/private-analysis-detail/)
  assert.equal((await api('tasks')).recent[0].state,'failed')
  assert.equal((await api('openChat',key)).messages.at(-1).text,'已完成初版。')
  assert.equal(app.requests.length,2)
})

function reviewPrompt(request) {
  const index=request.text.indexOf('【持续迭代分析】')
  assert.ok(index>=0)
  return request.text.slice(index)
}

test('重新分析只复用已保存的成果，重启后保留原目标和剩余次数，按建议续做',async t=>{
  const replies=['第一轮。\n【目标继续】','第二轮。\n【目标完成】','缺少结论','检查遗漏。\n【建议继续】','已核实。\n【目标完成】']
  const {app,api,send,key,home,index,body}=await setup(t,{respond:e=>replyText(e,replies[e.n-1])})
  const {version:retryAnalysis}=await api('iteration')
  const {done}=await send('核对交付',{goalLimit:2,goalPersistent:true})
  assert.equal(done.stats.goal.used,1)
  assert.equal(done.stats.goal.state,'error')
  const record=await index()
  const path=join(home,'web-analyses',key.id+'.json')
  assert.equal(JSON.parse(await readFile(path)).pending.turn,record.turnId)
  await app.restart()
  const fresh=await client(app)
  const chat=await fresh.api('openChat',key)
  assert.ok(!JSON.stringify(chat).includes('"reports"'))
  assert.equal(chat.messages.at(-1).text,'第二轮。')
  const retry={...body,retryAnalysis,prompt:''}
  for (const fields of [{goalLimit:10},{prompt:'替换原目标'},{images:[]},{mode:'chat'},{retryAnalysis:true}]) {
    assert.equal((await fresh.post('ask',{...retry,...fields})).status,400)
  }
  assert.equal((await fresh.post('ask',{...retry,retryAnalysis:'f'.repeat(64)})).status,409)
  const res=await fresh.post('ask',retry)
  const events=await Array.fromAsync(readEvents(res.body))
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.goalStep),['suggestion'])
  assert.equal(events.at(-1).stats.goal.state,'complete')
  assert.equal(events.at(-1).stats.goal.used,2)
  assert.equal(app.requests.length,5)
  assert.equal(reviewPrompt(app.requests[3]),reviewPrompt(app.requests[2]))
  assert.match(app.requests[4].text,/检查遗漏/)
  const reopened=await fresh.api('openChat',key)
  assert.equal(reopened.messages.length,chat.messages.length+2)
  assert.equal(reopened.messages.at(-3).analysis.state,'suggestion')
  assert.equal(JSON.parse(await readFile(path)).pending,undefined)
  const stale=await fresh.post('ask',{...retry,revision:reopened.revision})
  assert.equal((await Array.fromAsync(readEvents(stale.body))).at(-1).code,'historyChanged')
  assert.equal(app.requests.length,5)
})

test('旧版分析超时可从交接记录恢复，重新分析不新建主轮次',async t=>{
  const replies=['推进了一步。\n【目标继续】','已有成果。\n【目标完成】','缺少结论','验收通过。\n【确认完成】']
  const {app,api,send,key,home,index}=await setup(t,{respond:e=>replyText(e,replies[e.n-1])})
  const {policy,version}=await api('policy',{profile:key.profile})
  await api('policy',{profile:key.profile,version,policy:{...policy,auto:true,prepare:1,force:10}})
  await send('原始任务',{goalLimit:5,goalPersistent:true})
  const before=await index()
  assert.ok(before.previous?.length)
  const path=join(home,'web-analyses',key.id+'.json')
  await writeFile(path,JSON.stringify({[before.turnId]:{state:'error',text:'分析超时。'}}))
  const {done}=await send('',{retryAnalysis:(await api('iteration')).version})
  assert.equal(done.stats.goal.state,'complete')
  assert.equal(done.stats.goal.used,1)
  assert.equal(app.requests.length,4)
  assert.match(app.requests[3].text,/原始任务/)
  assert.match(app.requests[3].text,/已有成果/)
  const after=await index()
  assert.equal(after.threadId,before.threadId)
  assert.equal(after.turnId,before.turnId)
  assert.equal(after.revision,before.revision)
  assert.equal((await api('openChat',key)).messages.at(-1).analysis.text,'验收通过。')
})

test('独立分析临时网关错误重试，不重放主任务，不消耗续做次数',{timeout:40000},async t=>{
  const {app,send,home}=await setup(t,{
    respond:e=>replyText(e,e.n===1?'已交付。\n【目标完成】':'符合要求。\n【确认完成】'),
    failure:({n})=>n===2 && {status:502,error:{message:'private-analysis-detail'}}
  })
  const file=join(home,'config.toml')
  await writeFile(file,await readFile(file,'utf8')+'request_max_retries = 0\nstream_max_retries = 0\n')
  const {done,events}=await send('检查接口',{goalLimit:10,goalPersistent:true})
  assert.equal(done.stats.goal.state,'complete',JSON.stringify(done.stats.goal))
  assert.equal(done.stats.goal.used,0)
  assert.equal(done.stats.goal.analysis.retries,1)
  assert.ok(events.some(e=>e.phase==='analysis' && e.status.includes('秒后重试')))
  assert.doesNotMatch(JSON.stringify(events),/private-analysis-detail/)
  assert.equal(app.requests.length,3)
  assert.equal(reviewPrompt(app.requests[1]),reviewPrompt(app.requests[2]))
})

test('重新分析退避时重连只显示原回答，停止后可再次分析',{timeout:40000},async t=>{
  const {app,api,post,body,job,send,home,key}=await setup(t,{
    respond:e=>replyText(e,['主模型成果。\n【目标完成】','无标记','','确认达标。\n【确认完成】'][e.n-1]),
    failure:({n})=>n===3 && {status:503,error:{message:'private-analysis-error'}}
  })
  const file=join(home,'config.toml')
  await writeFile(file,await readFile(file,'utf8')+'request_max_retries = 0\nstream_max_retries = 0\n')
  await send('原始目标',{goalLimit:2,goalPersistent:true})
  const {version:retryAnalysis}=await api('iteration')
  const running=await post('ask',{...body,prompt:'',retryAnalysis})
  let end,watch
  for await (const e of readEvents(running.body)) {
    if (e.phase==='analysis' && e.status.includes('秒后重试')) {
      const stream=await post('watch',job)
      watch=Array.fromAsync(readEvents(stream.body))
      await api('control',{...job,action:'stop'})
    }
    end=e
  }
  assert.equal(end.interrupted,true)
  const events=await watch
  const snapshot=events[0]
  assert.ok(snapshot.reanalyzing)
  assert.equal(snapshot.prior.length,2)
  const chat=newChat('demo')
  const turn=beginTurn(chat,'连接任务')
  turn.watch=true
  const stream=new Response(events.map(e=>JSON.stringify(e)+'\n').join('')).body
  await runTurn(chat,turn,()=>{},async()=>stream)
  assert.equal(chat.messages.length,2)
  assert.equal(chat.messages[1].text,'主模型成果。')
  assert.equal(chat.messages[1].stopped,false)
  assert.equal((await api('openChat',key)).messages.at(-1).analysis.state,'error')
  assert.equal((await send('',{retryAnalysis})).done.stats.goal.state,'complete')
  assert.equal(app.requests.length,4)
})
