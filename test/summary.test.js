import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, stat, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, client } from './fixture.js'
import { readEvents } from '../public/api.js'
import { summaryPrompt } from '../src/summary.js'
import { handoff } from '../src/policy.js'

const chat = (profile,mode='chat')=>({profile,mode,id:randomUUID(),revision:0,route:'',effort:'',model:''})

test('交接剔除服务端续做和交接指令，同时保留真实用户引用、补充和助手结果',()=>{
  const messages=[{role:'user',text:'原始目标'},
    {role:'user',text:'【网页强制交接】自动消息',goalStep:'handoff'},
    {role:'assistant',text:'第一项成果'},
    {role:'user',text:'【网页目标续做】自动消息',goalStep:'continue'},
    {role:'user',text:'【网页目标续做】用户引用',steer:true},
    {role:'assistant',text:'最新成果'}]
  for (const prompt of [handoff(messages,2),summaryPrompt(messages),summaryPrompt(messages,{count:1,text:'旧摘要'})]) {
    assert.doesNotMatch(prompt,/自动消息/)
    assert.match(prompt,/用户引用/)
    assert.match(prompt,/最新成果/)
  }
})

async function ask(connection,body,prompt,options={}) {
  const response = await connection.post('ask',{...body,...options,prompt})
  const events = await Array.fromAsync(readEvents(response.body))
  const done = events.at(-1)
  assert.equal(done.type,'done',JSON.stringify(done))
  const ready = events.find(e=>e.type==='ready')
  body.route = ready.route
  body.revision = done.revision
  return {events,ready,done}
}

async function selection({api}) {
  const {version} = await api('summary')
  const {providers,provider} = await api('settings',{profile:'ocean'})
  return {profile:'ocean',route:providers.find(p=>p.id===provider).route,model:'summary-model',
    confirmed:true,version,count:40}
}

test('全局摘要在切换聊天配置和重启后保持固定，普通追问不调用，增量交接不重复发送旧消息',async t=>{
  const server=await fixture()
  t.after(()=>server.close())
  let connection=await client(server)
  const settings=await selection(connection)
  assert.equal((await connection.post('summary',{...settings,confirmed:false})).status,400)
  assert.equal((await connection.post('summary',{...settings,count:500})).status,400)
  await connection.api('summary',settings)
  assert.equal((await connection.post('summary',settings)).status,409)
  assert.equal(server.requests.length,0)
  const demo=chat('demo')
  const other=chat('skyline','ask')
  await ask(connection,demo,'first requirement')
  await ask(connection,demo,'earlier decision')
  await ask(connection,demo,'do not send this new request',{handoff:true})
  assert.deepEqual(server.requests.map(r=>r.profile),['demo','demo','ocean','demo'])
  const summary=server.requests[2]
  assert.equal(summary.model,'summary-model')
  assert.deepEqual(summary.tools,[])
  assert.match(summary.text,/earlier decision/)
  assert.doesNotMatch(summary.text,/do not send this new request/)
  assert.match(server.requests[3].text,/这里是 ocean/)
  assert.equal(server.requests[3].model,'demo-model')
  assert.equal((await connection.api('listChats',{profile:'ocean'})).items.length,0)
  const file=join(server.home,'.codex-demo','web-summaries',demo.id+'.json')
  assert.equal((await stat(file)).mode & 0o777,0o600)
  await server.restart()
  connection=await client(server)
  assert.equal((await connection.api('summary')).model,'summary-model')
  await ask(connection,demo,'after restart')
  assert.equal(server.requests.length,5)
  assert.match(server.requests.at(-1).text,/这里是 ocean/)
  await ask(connection,demo,'another handoff',{handoff:true})
  const delta=server.requests.at(-2)
  assert.equal(delta.profile,'ocean')
  assert.match(delta.text,/这里是 ocean/)
  assert.match(delta.text,/after restart/)
  assert.doesNotMatch(delta.text,/earlier decision/)
  await ask(connection,other,'different source')
  const {ready}=await ask(connection,other,'next stage',{handoff:true})
  assert.match(ready.handoffNote.label,/ocean.*summary-model/)
  assert.equal(server.requests.at(-2).profile,'ocean')
  assert.equal(server.requests.at(-1).profile,'skyline')
  assert.doesNotMatch(server.requests.at(-2).text,/first requirement|earlier decision/)
  const opened=await connection.api('openChat',{profile:other.profile,id:other.id})
  assert.match(opened.messages.at(-2).handoffNote.label,/ocean/)
  assert.match(opened.messages.at(-2).handoffNote.text,/历史摘要/)
  assert.equal(opened.messages.at(-2).handoffNote.text,ready.handoffNote.text)
  await connection.api('archiveChat',{profile:'demo',id:demo.id})
  assert.ok((await stat(file)).isFile())
  await connection.api('deleteChat',{profile:'demo',id:demo.id,archived:true})
  await assert.rejects(stat(file),{code:'ENOENT'})
})

test('摘要服务商变更时不向新地址外发，保留上次摘要和最近问答，并明确提示',async t=>{
  const server=await fixture()
  t.after(()=>server.close())
  const connection=await client(server)
  await connection.api('summary',await selection(connection))
  const body=chat('demo')
  await ask(connection,body,'initial request')
  await ask(connection,body,'next request',{handoff:true})
  const file=join(server.home,'.codex-ocean','config.toml')
  await writeFile(file,(await readFile(file,'utf8')).replace('/ocean/v1','/another/v1'))
  const {events,ready}=await ask(connection,body,'last request',{handoff:true})
  assert.ok(events.some(e=>e.type==='warning' && e.message.includes('重新确认')))
  assert.equal(ready.handoffNote.fallback,true)
  assert.deepEqual(server.requests.map(r=>r.profile),['demo','ocean','demo','demo'])
  assert.match(server.requests.at(-1).text,/这里是 ocean/)
  assert.match(server.requests.at(-1).text,/next request/)
  assert.equal((await connection.api('openChat',{profile:'demo',id:body.id})).messages.at(-2).handoffNote.fallback,true)
})

test('自动交接遇到摘要配置消失时继续本地交接，关闭模型后不再请求或警告',async t=>{
  const server=await fixture()
  t.after(()=>server.close())
  const c=await client(server)
  await c.api('summary',await selection(c))
  await rename(join(server.home,'.codex-ocean'),join(server.home,'not-installed'))
  const body=chat('demo')
  const {version,policy}=await c.api('policy',{profile:'demo'})
  await c.api('policy',{profile:'demo',version,policy:{...policy,auto:true,prepare:1,force:2}})
  await ask(c,body,'msg a')
  await ask(c,body,'msg b')
  const result=await ask(c,body,'auto next')
  assert.equal(result.ready.rotated,true)
  assert.equal(result.ready.handoffNote.fallback,true)
  assert.equal(server.requests.length,3)
  const saved=await c.api('summary')
  await c.api('summary',{version:saved.version,profile:'',model:'',route:'',count:20})
  const manual=await ask(c,body,'local',{handoff:true})
  assert.equal(manual.ready.handoffNote.fallback,false)
  assert.equal(server.requests.length,4)
})

test('本地回退保留首问和最近四十条；摘要输入过滤密钥和原始工具输出',()=>{
  const messages=Array.from({length:100},(_,i)=>({role:i%2?'assistant':'user',text:'[message-'+i+']'}))
  const context=handoff(messages)
  assert.match(context,/\[message-0\]/)
  assert.doesNotMatch(context,/\[message-59\]/)
  for(let i=60;i<100;i++) assert.ok(context.includes('[message-'+i+']'))
  const projected=summaryPrompt([...messages,{role:'user',text:'api_key=abc_12345\nsk-test-value-987654321'},
    {role:'assistant',text:'ok',steps:[{kind:'command',label:'pwd',status:'completed',aggregatedOutput:'raw-test-output'}]}])
  assert.match(projected,/message-39/)
  assert.doesNotMatch(projected,/abc_12345|sk-test|raw-test-output/)
  assert.ok(summaryPrompt(messages.map(m=>({...m,text:'x'.repeat(30000)}))).length<64000)
})

test('摘要临时线程与主任务分离，停止期间不会启动新的主线程',async t=>{
  const server=await fixture()
  t.after(()=>server.close())
  const c=await client(server)
  await c.api('summary',await selection(c))
  const body=chat('demo')
  await ask(c,body,'source')
  const runId=randomUUID()
  const stream=await c.post('ask',{...body,runId,prompt:'cancelled task',handoff:true})
  const events=[]
  for await (const e of readEvents(stream.body)) {
    events.push(e)
    if(e.type==='activity') await c.api('control',{id:body.id,profile:'demo',runId,action:'stop'})
  }
  assert.equal(events.at(-1).code,'interrupted')
  assert.equal(server.requests.filter(r=>r.profile==='demo').length,1)
  assert.equal((await c.api('openChat',{profile:'demo',id:body.id})).messages.length,2)
})

test('摘要模型实际返回空内容时，仅提示并回退本地，不向聊天模型发送摘要请求',async t=>{
  const server=await fixture({respond({payload,response,send}) {
    if(payload.model!=='summary-model') return
    send('response.completed',{response:{...response,status:'completed',output:[],
      usage:{input_tokens:10,output_tokens:0,total_tokens:10}}})
    return true
  }})
  t.after(()=>server.close())
  const c=await client(server)
  await c.api('summary',await selection(c))
  const body=chat('demo','ask')
  await ask(c,body,'original prompt')
  const {ready,events}=await ask(c,body,'follow up',{handoff:true})
  assert.equal(ready.handoffNote.fallback,true)
  assert.ok(events.some(e=>e.type==='warning'&&e.message.includes('本地摘要')))
  assert.deepEqual(server.requests.map(r=>r.profile),['demo','ocean','demo'])
  assert.match(server.requests.at(-1).text,/original prompt/)
  assert.doesNotMatch(server.requests.at(-1).text,/请为接手同一任务/)
  await assert.rejects(stat(join(server.home,'.codex-demo','web-summaries',body.id+'.json')),{code:'ENOENT'})
})
