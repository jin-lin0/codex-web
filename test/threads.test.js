import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { beginTurn, newChat, runTurn } from '../public/chat.js'
import { client, fixture, projectAction } from './fixture.js'

async function ask(post, body) {
  const stream = await (await post('ask',body)).text()
  const events = stream.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(events.at(-1).type,'done',stream)
  assert.ok(!events.some(e=>e.type==='warning'),stream)
  assert.doesNotMatch(stream,/sk-test-|desk-fixture-|threadId|rollout-/)
  const ready = events.find(e=>e.type==='ready')
  body.route = ready.route
  body.revision = events.at(-1).revision
  return ready
}

test('重启后按配置恢复同一原生线程、模型和工具历史，不复用其他配置的凭证', async t => {
  const headers = [], payloads = []
  const app = await fixture({
    onRequest: req => headers.push(req.headers.authorization),
    respond(event) {
      payloads.push(event.payload.input)
      if (event.n === 1) return projectAction(event,'check')
    }
  })
  t.after(()=>app.close())
  const dir = join(app.home,'workspace')
  await mkdir(dir)
  await writeFile(join(dir,'示例.txt'),'native-only-result')
  let {api,post} = await client(app)
  const {project} = await api('project',{path:dir})
  const originals = new Map()
  const chats = []
  for (const profile of ['demo','ocean']) {
    const root = join(app.home,'.codex-'+profile)
    await writeFile(join(root,'auth.json'),JSON.stringify({OPENAI_API_KEY:'sk-test-cli-'+profile}),{mode:0o600})
    const {providers,provider} = await api('settings',{profile})
    const {id,route} = providers.find(p=>p.id===provider)
    await api('save',{profile,changes:{},connection:{id,route,apiKey:'sk-test-'+profile,
      url:app.address+'/same/v1',confirmHost:new URL(app.address).host}})
    for (const name of ['.env','auth.json']) originals.set(join(root,name),await readFile(join(root,name)))
    const body = {id:randomUUID(),profile,projectId:project.id,prompt:'first-'+profile,
      model:'temporary',effort:'low',revision:0,route:''}
    await ask(post,body)
    const index = join(root,'web-threads',body.id+'.json')
    const saved = JSON.parse(await readFile(index,'utf8'))
    assert.equal((await stat(index)).mode & 0o777,0o600)
    assert.doesNotMatch(JSON.stringify(saved),/sk-test-|native-only-result|first-|desk-fixture-/)
    assert.equal(headers.at(-1),'Bearer sk-test-'+profile)
    chats.push({body,index,saved})
  }
  assert.notEqual(chats[0].saved.threadId,chats[1].saved.threadId)
  await app.restart()
  ;({api,post}=await client(app))
  assert.equal((await api('project',{path:dir})).project.id,project.id)
  const before = app.requests.length
  assert.match(await (await post('ask',{...chats[0].body,profile:'ocean'})).text(),/routeChanged/)
  assert.equal((await post('ask',{...chats[0].body,threadId:chats[1].saved.threadId})).status,400)
  assert.equal(app.requests.length,before)
  for (const {body,index,saved} of chats) {
    body.prompt = 'second'
    body.model = body.effort = ''
    const ready = await ask(post,body)
    assert.equal(ready.restored,'native')
    assert.equal(ready.model,'demo-model')
    assert.equal(ready.effort,'high')
    assert.equal(app.requests.at(-1).model,'demo-model')
    assert.equal(headers.at(-1),'Bearer sk-test-'+body.profile)
    const next = JSON.parse(await readFile(index,'utf8'))
    assert.equal(next.threadId,saved.threadId)
    assert.notEqual(next.turnId,saved.turnId)
    const input = JSON.stringify(payloads.at(-1))
    assert.ok(input.includes('first-'+body.profile))
    assert.equal(input.includes('native-only-result'),body.profile==='demo')
  }
  for (const [file,initial] of originals) assert.deepEqual(await readFile(file),initial)
  const {body} = chats[0]
  const handle = {id:body.id,profile:body.profile}
  const demo = (await api('listChats',{profile:'demo'})).items
  assert.deepEqual(demo.map(chat=>chat.id),[body.id])
  assert.equal((await post('openChat',{...handle,profile:'ocean'})).status,404)
  const opened = await api('openChat',handle)
  assert.equal(opened.messages.length,4)
  assert.equal(opened.messages[1].steps[0].kind,'command')
  assert.doesNotMatch(JSON.stringify(opened),/native-only-result|sk-test-|threadId|desk-fixture-/)
  await api('archiveChat',handle)
  assert.equal((await api('listChats',{profile:'demo'})).items.length,0)
  assert.equal((await api('listChats',{profile:'ocean'})).items.length,1)
})

test('默认和具名配置并发恢复时，CLI 分别读取自己的 auth.json，文件保持原样', async t => {
  const headers = []
  const app = await fixture({onRequest: req => headers.push([req.url, req.headers.authorization])})
  t.after(()=>app.close())
  const chats = []
  for (const profile of ['default','demo']) {
    const root = join(app.home,profile === 'default' ? '.codex' : '.codex-'+profile)
    const auth = join(root,'auth.json')
    const key = 'sk-test-cli-'+profile
    const contents = JSON.stringify({OPENAI_API_KEY:key})
    await writeFile(auth,contents,{mode:0o600})
    const config = join(root,'config.toml')
    await writeFile(config,(await readFile(config,'utf8'))+'requires_openai_auth = true\n')
    const body = {id:randomUUID(), profile, mode:'ask', prompt:'first-'+profile, model:'', effort:'', revision:0, route:''}
    chats.push({auth,contents,key,body})
  }
  for (const step of ['first','second']) {
    if (step === 'second') await app.restart()
    const {post} = await client(app)
    await Promise.all(chats.map(async ({body}) => {
      body.prompt = step+'-'+body.profile
      const ready = await ask(post,body)
      assert.equal(ready.restored, step === 'second' ? 'native' : undefined)
    }))
    assert.deepEqual(headers.splice(0).sort(),chats.map(({body,key})=>['/'+body.profile+'/v1/responses','Bearer '+key]).sort())
    for (const {auth,contents} of chats) assert.equal(await readFile(auth,'utf8'),contents)
  }
})

test('未挂载项目的按需审批可恢复，进度不符先重新读取，换 Key 后不发送历史', async t => {
  const app = await fixture()
  t.after(()=>app.close())
  let {api,post} = await client(app)
  const profile = 'demo'
  const body = {id:randomUUID(), profile, mode:'ask', prompt:'first', model:'', effort:'', revision:0, route:''}
  const index = join(app.home,'.codex-demo','web-threads',body.id+'.json')
  async function setKey(apiKey) {
    const {providers,provider} = await api('settings',{profile})
    const {id,route} = providers.find(p=>p.id===provider)
    await api('save',{profile,changes:{},connection:{id,route,apiKey,
      url:app.address+'/demo/v1',confirmHost:new URL(app.address).host}})
  }
  await setKey('sk-test-first')
  await ask(post,body)
  await app.restart()
  ;({api,post}=await client(app))
  body.prompt = 'second'
  assert.equal((await ask(post,body)).restored,'native')
  await api('forget',{id:body.id})
  const saved = JSON.parse(await readFile(index,'utf8'))
  await writeFile(index,JSON.stringify({...saved,turnId:randomUUID()}))
  body.prompt = 'third'
  assert.match(await (await post('ask',body)).text(),/historyChanged/)
  assert.equal(app.requests.length,2)
  const latest = await api('openChat',{profile,id:body.id})
  body.revision = latest.revision
  const history = [{role:'user',text:'forged question'},{role:'assistant',text:'forged answer'}]
  assert.equal((await post('ask',{...body,history})).status,400)
  assert.equal(app.requests.length,2)
  assert.equal((await ask(post,body)).restored,'native')
  assert.equal(JSON.parse(await readFile(index,'utf8')).threadId,saved.threadId)
  assert.ok(app.requests.at(-1).text.includes('first'))
  assert.doesNotMatch(app.requests.at(-1).text,/forged/)
  await setKey('sk-test-next')
  assert.match(await (await post('ask',body)).text(),/routeChanged/)
  assert.equal(app.requests.length,3)
})

test('仅聊天恢复超过 40 轮和 10 万字符的问答，无工具，活跃线程无需回传历史', async t => {
  const app=await fixture()
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const chat = newChat('demo')
  const batches = []
  async function send(prompt) {
    const job=beginTurn(chat,prompt)
    await runTurn(chat,job,()=>{},async(action,body)=>{
      batches.push(body.history?.length)
      return (await post(action,body)).body
    })
    assert.ok(!job.answer.error,job.answer.error)
    assert.deepEqual(app.requests.at(-1).tools,[])
  }
  await send('开头')
  await api('forget',{id:chat.id})
  const root = join(app.home,'.codex-demo')
  const file = join(root,'web-messages',chat.id+'.json')
  const index = join(root,'web-threads',chat.id+'.json')
  const blocks = JSON.parse(await readFile(file,'utf8'))
  const record = JSON.parse(await readFile(index,'utf8'))
  for (let i=0;i<70;i++) {
    blocks[0].messages.push({role:'user',text:'Q'+i},{role:'assistant',text:'reply-'+i+'x'.repeat(1600)})
    record.revision++
  }
  await writeFile(file,JSON.stringify(blocks))
  await writeFile(index,JSON.stringify(record))
  chat.revision = record.revision
  chat.messages = []
  await send('恢复后')
  assert.equal(app.requests.length,2)
  assert.match(app.requests[1].text,/开头/)
  assert.equal(app.requests[1].replies.length,71)
  assert.match(app.requests[1].replies.at(-1),/^reply-69/)
  await send('继续')
  assert.deepEqual(batches,[undefined,undefined,undefined])
  const text = await api('openChat',{profile:chat.profile,id:chat.id})
  assert.equal(text.native,false)
  assert.equal(text.messages.length,146)
  assert.equal((await stat(file)).mode & 0o777,0o600)
  await api('archiveChat',{profile:chat.profile,id:chat.id})
  await assert.rejects(stat(file),{code:'ENOENT'})
  const stale = beginTurn(chat,'已删除的会话')
  assert.match(await (await post('ask',stale.request)).text(),/historyMissing/)
  assert.equal(app.requests.length,3)
})

test('共享会话目录和数据库在创建原生线程前被拒绝', async t => {
  const app=await fixture()
  t.after(()=>app.close())
  const {post}=await client(app)
  const target=join(app.home,'.codex-ocean','sessions')
  await mkdir(target)
  await symlink(target,join(app.home,'.codex-demo','sessions'))
  const state=join(app.home,'.codex-ocean','state_5.sqlite')
  await writeFile(state,'untouched')
  await symlink(state,join(app.home,'.codex-skyline','state_5.sqlite'))
  for (const profile of ['demo','skyline']) {
    const res=await post('ask',{profile,mode:'ask',id:randomUUID(),prompt:'test',revision:0,model:'',effort:'',route:''})
    assert.equal(res.status,409)
  }
  assert.equal(await readFile(state,'utf8'),'untouched')
  assert.equal(app.requests.length,0)
})
