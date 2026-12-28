import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { client, fixture } from './fixture.js'

async function turn(post,body) {
  const raw = await (await post('ask',body)).text()
  const events = raw.trim().split('\n').map(line=>JSON.parse(line))
  const done = events.at(-1)
  assert.equal(done.type,'done',raw)
  assert.equal(done.stored,true)
  const ready = events.find(e=>e.type==='ready')
  body.route = ready.route
  body.revision = done.revision
  return ready
}

test('终端创建、网页续聊、终端继续和重新打开都使用同一原生线程',async t=>{
  const app = await fixture()
  t.after(()=>app.close())
  const cwd = join(app.home,'terminal-project')
  await mkdir(cwd)
  const profile = 'demo'
  async function cli(...args) {
    const task = promisify(execFile)('codex-profile',['cli',profile,'exec',
      '--skip-git-repo-check','--sandbox','read-only','--json',...args],
    {cwd,env:{HOME:app.home,PATH:process.env.PATH,CODEX_PROFILE_NO_UPDATE_CHECK:'1'},timeout:30000})
    task.child.stdin.end()
    const {stdout} = await task
    return JSON.parse(stdout.split('\n')[0]).thread_id
  }
  const threadId = await cli('from-terminal')
  const {api,post} = await client(app)
  assert.deepEqual((await api('listChats',{profile:'ocean'})).items,[])
  const list = await api('listChats',{profile})
  assert.equal(list.items.length,1)
  assert.doesNotMatch(JSON.stringify(list),/desk-fixture-|收到|threadId|rollout-/)
  const id = list.items[0].id
  assert.notEqual(id,threadId)
  const key = {profile,id}
  assert.equal((await post('openChat',{profile,id:threadId})).status,404)
  assert.equal((await post('openChat',{...key,profile:'ocean'})).status,404)
  await api('archiveChat',key)
  const archive=await api('listChats',{profile,archived:true})
  assert.deepEqual(archive.items.map(c=>c.id),[id])
  assert.doesNotMatch(JSON.stringify(archive),/archived_sessions|threadId|rollout-/)
  await api('restoreChat',key)
  assert.deepEqual((await api('listChats',{profile})).items.map(c=>c.id),[id])
  const chat = await api('openChat',key)
  assert.equal(chat.messages[0].text,'from-terminal')
  assert.ok(chat.confirmProvider.includes('Loopback'))
  assert.equal((await api('projects')).projects.length,0)
  assert.equal((await post('attachChat',{...key,route:'wrong'})).status,409)
  assert.equal(app.requests.length,1)
  const {project} = await api('project',{path:cwd})
  assert.equal(project.id,chat.project.id)
  const {route,revision} = await api('attachChat',{...key,route:chat.route})
  const body = {...key,route,revision,projectId:project.id,prompt:'from-web',model:'',effort:''}
  assert.equal((await turn(post,body)).restored,'native')
  assert.match(app.requests.at(-1).text,/from-terminal/)
  assert.equal(await cli('resume',threadId,'second-terminal-turn'),threadId)
  assert.match(app.requests.at(-1).text,/from-web/)
  assert.match(await (await post('ask',body)).text(),/historyChanged/)
  assert.equal(app.requests.length,3)
  const latest = await api('openChat',key)
  assert.deepEqual(latest.messages.filter(m=>m.role==='user').map(m=>m.text),['from-terminal','from-web','second-terminal-turn'])
  assert.equal(latest.confirmProvider,undefined)
  await api('renameChat',{...key,name:'终端和网页同步'})
  assert.equal((await api('listChats',{profile})).items[0].name,'终端和网页同步')
  assert.equal((await api('listChats',{profile,query:'second-terminal-turn'})).items[0].id,id)
  await assert.rejects(stat(join(app.home,'.codex-demo','web-messages')),{code:'ENOENT'})
  await api('archiveChat',key)
  assert.deepEqual((await api('listChats',{profile})).items,[])
  const archived = {...key,archived:true}
  const results = await api('listChats',{profile,archived:true,query:'second-terminal-turn'})
  assert.deepEqual(results.items.map(c=>c.id),[id])
  assert.equal((await post('deleteChat',key)).status,409)
  assert.equal((await post('deleteChat',{...archived,profile:'ocean'})).status,404)
  assert.equal((await post('deleteChat',{...archived,id:threadId})).status,404)
  assert.equal((await post('deleteChat',{...archived,threadId})).status,400)
  assert.equal((await post('listChats',{profile,archived:'true'})).status,400)
  await api('deleteChat',archived)
  assert.deepEqual((await api('listChats',{profile,archived:true})).items,[])
  const root=join(app.home,'.codex-demo')
  assert.equal((await readdir(join(root,'archived_sessions'))).some(f=>f.includes(threadId)),false)
  await assert.rejects(stat(join(root,'web-threads',id+'.json')),{code:'ENOENT'})
})

test('仅聊天支持归档、搜索、只读预览和恢复，归档期间不可续聊', async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {post,api}=await client(app)
  const key={profile:'demo',id:randomUUID()}
  const body={...key,mode:'chat',prompt:'我的测试',route:'',revision:0,model:'',effort:''}
  await turn(post,body)
  await api('archiveChat',key)
  assert.deepEqual((await api('listChats',{profile:'demo'})).items,[])
  assert.equal((await post('openChat',key)).status,404)
  assert.match(await (await post('ask',body)).text(),/historyMissing/)
  const matches=await api('listChats',{profile:'demo',query:'测试',archived:true})
  assert.deepEqual(matches.items.map(c=>c.id),[key.id])
  assert.equal((await api('previewChat',{...key,archived:true})).messages[0].text,body.prompt)
  await api('restoreChat',key)
  assert.equal((await api('openChat',key)).messages.length,2)
  assert.equal((await post('deleteChat',{...key,archived:true})).status,404)
  await api('deleteChat',{...key,native:false})
  assert.equal((await post('openChat',key)).status,404)
})

test('仅聊天与原生轮次交错后按顺序展示，只单独保存没有原生轮次的问答',async t=>{
  const app = await fixture()
  t.after(()=>app.close())
  const {api,post} = await client(app)
  const key = {profile:'demo',id:randomUUID()}
  const body = {...key,route:'',revision:0,model:'',effort:''}
  const turns = ['chat','ask','chat','chat','ask','ask']
  const prompts = []
  for (const [i,mode] of turns.entries()) {
    body.mode = mode
    body.prompt = 'question-'+i
    prompts.push(body.prompt)
    await turn(post,body)
    const request = app.requests.at(-1)
    assert.equal(request.tools.includes('exec_command'),mode==='ask')
    assert.deepEqual(request.text.match(/question-\d/g),prompts)
    const opened = await api('openChat',key)
    assert.deepEqual(opened.messages.filter(m=>m.role==='user').map(m=>m.text),prompts)
  }
  const root = join(app.home,'.codex-demo')
  const text = await readFile(join(root,'web-messages',key.id+'.json'),'utf8')
  assert.deepEqual(text.match(/question-\d/g),['question-0','question-2','question-3'])
  assert.doesNotMatch(await readFile(join(root,'web-threads',key.id+'.json'),'utf8'),/question-|收到/)
  assert.equal((await api('listChats',{profile:'demo'})).items.length,1)
  body.mode='chat'
  body.prompt='web-only-final-question'
  await turn(post,body)
  await api('archiveChat',key)
  const filter={profile:key.profile,query:body.prompt}
  assert.deepEqual((await api('listChats',filter)).items,[])
  assert.deepEqual((await api('listChats',{...filter,archived:true})).items.map(c=>c.id),[key.id])
  await api('restoreChat',key)
  assert.equal((await post('deleteChat',{...key,native:false})).status,409)
  await api('deleteChat',{...key,native:true})
  await assert.rejects(stat(join(root,'web-messages',key.id+'.json')),{code:'ENOENT'})
  assert.deepEqual((await api('listChats',{profile:'demo'})).items,[])
})

test('批量操作只处理选中的同配置对话，逐项报告过期记录，先校验整个请求',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const profile='demo'
  const items=[{id:randomUUID(),native:true},{id:randomUUID(),native:false}]
  for (const {id,native} of items) {
    await turn(post,{profile,id,mode:native?'ask':'chat',prompt:'bulk test',route:'',revision:0,model:'',effort:''})
  }
  const list=async archived=>(await api('listChats',{profile,archived})).items.map(c=>c.id).sort()
  const both=items.map(i=>i.id).sort()
  const request={profile,action:'archiveChat',items,archived:false}
  assert.equal((await post('batchChats',{...request,items:[...items,items[0]]})).status,400)
  assert.equal((await post('batchChats',{...request,items:[...items,{...items[1],profile:'ocean'}]})).status,400)
  assert.equal((await post('batchChats',{...request,action:'restoreChat'})).status,400)
  assert.deepEqual(await list(false),both)
  const unknown={id:randomUUID(),native:true}
  const {results}=await api('batchChats',{...request,items:[items[0],unknown,items[1]]})
  assert.deepEqual(results.filter(r=>!r.error).map(r=>r.id).sort(),both)
  assert.match(results[1].error,/不存在/)
  assert.deepEqual(await list(true),both)
  assert.deepEqual(await list(false),[])
  await api('batchChats',{...request,archived:true,action:'restoreChat'})
  assert.deepEqual(await list(false),both)
  await api('batchChats',{...request,action:'deleteChat'})
  assert.deepEqual(await list(false),[])
  assert.deepEqual(await list(true),[])
})
