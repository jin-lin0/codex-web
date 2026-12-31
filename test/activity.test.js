import { test } from 'node:test'
import assert from 'node:assert/strict'
import { projectActivity } from '../src/activity.js'
import { Approvals } from '../src/approvals.js'
import { beginTurn, newChat, runTurn } from '../public/chat.js'

// Pure metadata examples. None of these paths are opened.
const root = '/test/project'
const change = { kind: { type: 'update', move_path: root + '/next.js' }, path: root + '/old.js',
  diff: '@@ -1 +1 @@\n-old-private\n+new-private\n' }

test('浏览器失败在列表中只展示状态，不带网址和诊断原文',()=>{
  const events=[]
  const observe=projectActivity(root,event=>events.push(event))
  for (const [text,reason] of [['private.test · 页面返回 HTTP 403。','HTTP 403'],
    ['private.test · 连接被重置（ECONNRESET）。','连接被重置'],['浏览器验证超时（25 秒）· 启动 Chrome。','请求超时']]) {
    const item={type:'dynamicToolCall',tool:'browser_check',id:'abc',success:false,status:'failed',
      contentItems:[{type:'inputText',text}]}
    observe('item/completed',{item})
    assert.equal(events.at(-1).step.reason,reason)
  }
  assert.doesNotMatch(JSON.stringify(events),/private|Chrome/)
})

test('执行摘要可识别移动、删除和未公开文件，超过 80 步仍保留脱敏记录', () => {
  const events = []
  const observe = projectActivity(root, event => events.push(event))
  const item = { type: 'fileChange', id: 'private-id', changes: [
    change, { kind: { type:'delete' }, path:'src/old.js', diff:'one\ntwo' },
    { ...change, path:'../other/x' }, { ...change, path:'nested/.env.local' },
    { ...change, path:'a.key' }, { ...change, kind:{type:'update', move_path:'/other/private.js'} }
  ], status:'completed' }
  observe('item/started',{item})
  observe('item/completed',{item})
  const files = events.at(-1).step.files
  assert.deepEqual(files[0], {kind:'update',path:'old.js',to:'next.js',added:1,removed:1})
  assert.deepEqual(files[1], {kind:'delete',path:'src/old.js',to:'',added:0,removed:2})
  assert.deepEqual(files.slice(2).map(file => file.kind), Array(4).fill('hidden'))
  for (let i=0; i<100; i++) observe('item/completed', {item:{
    type:'commandExecution', id:String(i), status:'completed', commandActions:[{ type:'unknown',command:'npm test --private' }],
    aggregatedOutput:'private-output', command:'private-command', exitCode:0, durationMs:18
  }})
  assert.equal(events[2].step.label,'npm test')
  assert.equal(events.at(-1).index,100)
  assert.equal(events.length,102)
  assert.doesNotMatch(JSON.stringify(events), /private|\.env|a\.key|other|\/test\//)
})

test('不接受目录外、内容不完整或含不可见控制符的审批，补丁更新会撤销旧审批', () => {
  const events = [], decisions = []
  const approvals = new Approvals(e => events.push(e), root)
  const reply = result => decisions.push(result.decision)
  const request = (method, params) => approvals.request({ id:1, method:'item/'+method+'/requestApproval', params:{ itemId:'test', ...params } }, reply)
  for (const params of [
    {cwd:'/test/other',command:'pwd'}, {cwd:root,command:12}, {cwd:root,command:'pwd\u202e'},
    {cwd:root,command:'x'.repeat(64001)}, {cwd:root,command:'pwd',additionalPermissions:{}}
  ]) request('commandExecution', params)
  assert.deepEqual(decisions, Array(5).fill('decline'))
  const started = changes => approvals.observe('item/started',{item:{type:'fileChange',id:'test',changes}})
  for (const value of [null, {...change,diff:null}, {...change,path:'../outside'}, {...change,path:'.env'}]) {
    started([value])
    request('fileChange',{})
  }
  assert.deepEqual(decisions, Array(9).fill('decline'))
  started([change])
  request('fileChange',{})
  const preview = events.at(-1)
  assert.match(preview.detail, /old.js → next.js/)
  approvals.observe('item/fileChange/patchUpdated',{itemId:'test',changes:[]})
  assert.equal(decisions.length,10)
  assert.equal(events.at(-1).type,'resolved')
  assert.throws(()=>approvals.decide(preview.requestId,'accept'))
})

test('追问只发送新问题，断流会终止执行中状态', async () => {
  const chat = newChat('demo')
  chat.route = 'demo:' + 'a'.repeat(64)
  chat.messages.push({role:'user',text:'问题'}, {role:'assistant',text:'回答',steps:[{ label:'omitted' }]})
  const job = beginTurn(chat, '追问')
  const event = {type:'step',index:0,step:{kind:'command',status:'inProgress',label:'pwd'}}
  const bodies = []
  await runTurn(chat,job,()=>{},async (_action,body)=>{
    bodies.push(body)
    return new Response(JSON.stringify(event)+'\n').body
  })
  assert.equal(job.answer.steps[0].status,'unknown')
  assert.match(job.answer.error,/中断/)
  assert.equal(bodies.length,1)
  assert.equal(bodies[0].prompt,'追问')
  assert.equal(bodies[0].route,chat.route)
  assert.doesNotMatch(JSON.stringify(bodies), /omitted|问题|回答|history/)
})

test('即时补充按发送位置分开显示，重连和替换回复不重复，重试带上本轮所有输入',async()=>{
  const prior=[{role:'user',text:'上一轮'},{role:'assistant',text:'已完成'}]
  const prompt='第一行\n第二行'
  const chat=newChat('demo')
  chat.messages=[...prior]
  chat.draftImages=['原图']
  const job=beginTurn(chat,prompt)
  const steers=[{text:'调整范围',offset:3,images:['附图']},{text:'保留测试',offset:3}]
  const expected=['上一轮','已完成',prompt,'进行中','调整范围','保留测试','新答复']
  const events=[
    {type:'delta',text:'进行中'},
    ...steers.map(({text,images})=>({type:'steered',text,images})),
    {type:'delta',text:'\n\n新答复'},
    {type:'snapshot',prompt,prior,images:['原图'],steers,text:'进行中\n\n新答复',queue:[]},
    {type:'replace',text:'进行中\n\n新答复'},
    {type:'done',revision:2,interrupted:true}
  ]
  const views=[]
  await runTurn(chat,job,type=>{
    if (type==='steered' || type==='snapshot' || type==='replace' || type==='delta' && job.steers.length) views.push(chat.messages.map(m=>m.text))
  },async()=>new Response(events.map(e=>JSON.stringify(e)).join('\n')).body)
  assert.deepEqual(views,[[...expected.slice(0,5),''],[...expected.slice(0,6),''],expected,expected,expected])
  assert.deepEqual(chat.messages[4].images,['附图'])
  assert.equal(job.answer.stopped,true)
  const retry=beginTurn(chat,'',true)
  assert.equal(retry.request.prompt,prompt+'\n调整范围\n保留测试')
  assert.deepEqual(retry.request.images,['原图','附图'])
  assert.deepEqual(chat.messages.map(m=>m.text),['上一轮','已完成',retry.request.prompt,''])
})
