import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, client, toolAction } from './fixture.js'
import { readEvents } from '../public/api.js'
import { handoff } from '../src/policy.js'
import { Approvals } from '../src/approvals.js'

async function setup(t,options={}) {
  const app = await fixture(options)
  t.after(()=>app.close())
  const {post,api} = await client(app)
  const key = {id:randomUUID(),profile:'demo'}
  const job = {...key,runId:randomUUID()}
  const body = {...job,model:'',effort:'',revision:0,route:'',mode:'ask',prompt:'停止测试'}
  const home = join(app.home,'.codex-demo')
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
  await api('policy',{profile:'demo',version,policy:{...policy,initial:'fixture-policy',auto:true,prepare:2,rotate:3,limit:5}})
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
  const chat=await reopened.api('openChat',key)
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
  assert.equal((await post('policy',{...update,policy:{rotate:55}})).status,400)
  await api('policy',update)
  assert.equal((await post('policy',update)).status,409)
  assert.equal((await stat(join(home,'web-policy.json'))).mode & 0o777,0o600)
  assert.equal((await post('ask',{...body,prompt:'a'.repeat(1001)})).status,400)
  assert.equal((await api('policy',{profile:'ocean'})).policy.promptLimit,64000)
  assert.equal((await post('models',{profile,preview:{url:app.address,confirmHost:new URL(app.address).host}})).status,400)
  assert.equal(app.requests.length,0)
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
  assert.match(JSON.stringify((await api('openChat',key)).messages),/additional instruction/)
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
    const item={type:'message',role:'assistant',id:'msg_'+e.n,status:'completed',
      content:[{type:'output_text',text:'已检查，下一步验证。\n【交接后继续】',annotations:[]}]}
    e.send('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}})
    e.send('response.output_item.done',{output_index:0,item})
    e.send('response.completed',{response:{...e.response,status:'completed',output:[item],
      usage:{input_tokens:20,output_tokens:6,total_tokens:26}}})
    return true
  }})
  const {policy,version}=await api('policy',{profile:'demo'})
  await api('policy',{profile:'demo',version,policy:{...policy,auto:true,prepare:1,rotate:2,limit:4}})
  const {events}=await send('continue work')
  assert.equal(events.filter(e=>e.type==='next').length,1,JSON.stringify(events.map(e=>e.type)))
  assert.equal(app.requests.length,4)
  assert.match(app.requests[2].text,/网页自动交接/)
  assert.equal((await index()).previous.length,1)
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
