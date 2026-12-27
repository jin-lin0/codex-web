import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { mkdir, readFile, stat } from 'node:fs/promises'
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
})
