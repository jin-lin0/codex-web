import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, client } from './fixture.js'

test('临时切换、撤销及保存默认模型和推理强度沿用同一个 CLI 线程', async t => {
  const payloads = []
  const local = await fixture({ respond({payload}) { payloads.push(payload) } })
  t.after(() => local.close())
  const { api, post } = await client(local)
  const profile = 'demo'
  const file = join(local.home,'.codex-demo','config.toml')
  const config = (await readFile(file,'utf8')).replace('model_reasoning_effort = "high"',
    'model_supports_reasoning_summaries = true')
  await writeFile(file, config)
  const chat = { id:randomUUID(), profile, history:[], revision:0, route:'' }
  async function ask(model, effort, expectedModel, expectedEffort) {
    const prompt = '问题' + chat.revision
    const response = await post('ask', { ...chat, prompt, model, effort })
    const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.at(-1).type, 'done')
    assert.equal(events[0].fresh, chat.revision === 0)
    const ready = events.find(e => e.type === 'ready')
    assert.equal(ready.resumed, false)
    assert.equal(ready.model, expectedModel)
    assert.equal(ready.effort, expectedEffort)
    if (chat.route) assert.equal(ready.route, chat.route)
    const payload = payloads.at(-1)
    assert.equal(payload.model, expectedModel)
    assert.equal(payload.reasoning?.effort, expectedEffort || undefined)
    // Native assistant items survive a switch. Browser history is only a
    // fallback and would appear as a single serialized user message.
    assert.equal(payload.input.filter(item => item.role === 'assistant').length, chat.revision)
    assert.doesNotMatch(local.requests.at(-1).text, /浏览器副本/)
    chat.history.push({role:'user', text:prompt}, {role:'assistant', text:'浏览器副本'})
    chat.revision = events.at(-1).revision
    chat.route = ready.route
  }
  await ask('test-web','high','test-web','high')
  await ask('sample-demo','high','sample-demo','high')
  await ask('','','demo-model','')
  assert.equal(await readFile(file,'utf8'), config)
  const { version } = await api('settings',{profile})
  await api('save', {profile, version, changes:{model:'saved-model',effort:'medium'}})
  await ask('','','saved-model','medium')
  await ask('','low','saved-model','low')
  await api('save', {profile,changes:{model:'next-model'}})
  await ask('temporary','','temporary','medium')
  await ask('','','next-model','medium')
})

test('隔离 HOME + 真实 codex-profile / Codex + 本地模拟中转站', {timeout: 90000}, async t => {
  const local = await fixture()
  t.after(() => local.close())
  const { api, post } = await client(local)
  async function ask(body) {
    const response = await post('ask', body)
    const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    if (events.at(-1).type !== 'done') {
      assert.fail('对话没有完成 ' + JSON.stringify(events) + ' 本地请求数 ' + local.requests.length)
    }
    const text = events.reduce((s, event) => event.type === 'delta' ? s + event.text : event.type === 'replace' ? event.text : s, '')
    return {text, ready: events.find(e => e.type === 'ready'), events}
  }
  assert.equal((await post('profiles', {}, {origin:'http://example.com'})).status, 403)
  assert.equal((await post('profiles', {}, {'x-desk-token':'bad'})).status, 403)
  assert.equal((await post('settings', {profile:'../demo'})).status, 404)
  assert.equal((await post('config/read')).status, 404)
  assert.deepEqual((await api('profiles')).profiles, ['default','demo','ocean','skyline'])
  await mkdir(join(local.home,'.codex-shared'))
  await symlink(join(local.home,'.codex-demo','config.toml'),join(local.home,'.codex-shared','config.toml'))
  assert.equal((await post('save',{profile:'shared',changes:{effort:'low'}})).status,409)
  const profile = 'demo'
  const settings = await api('settings', { profile })
  assert.equal(settings.model, 'demo-model')
  assert.equal(settings.effort, 'high')
  assert.equal(settings.verbosity, '')
  assert.deepEqual(await api('defaults',{profile}), {model:'demo-model',effort:'high',writable:true})
  assert.equal((await post('defaults',{profile,cwd:local.home})).status,400)
  assert.equal(settings.provider, 'local')
  assert.equal(settings.providers.find(p=>p.id==='local').host, local.address)
  assert.deepEqual(Object.keys(settings.providers[0]).sort(),['editable','host','id','keyMode','name','route'])
  assert.doesNotMatch(JSON.stringify(settings),/\/demo\/v1|config\.toml|auth|credential|envKey/i)
  assert.equal(local.requests.length, 0)
  const start = { id: randomUUID(), profile, prompt:'第一次', history:[], revision:0, route:'', effort:'', model:'' }
  const first = await ask(start)
  assert.equal(first.text, '收到，这里是 demo。')
  assert.ok(first.events.filter(e=>e.type==='delta').length > 1)
  assert.deepEqual(local.requests[0].tools, [])
  const followup = { ...start, route:first.ready.route, revision:1, prompt:'再追问',
    history:[{role:'user',text:start.prompt},{role:'assistant',text:first.text}] }
  const next = await ask(followup)
  assert.equal(next.events[0].fresh, false)
  assert.equal(next.text, first.text)
  assert.match(local.requests[1].text, /第一次/)
  assert.match(local.requests[1].text, /再追问/)
  assert.equal((await post('ask', {...start, profile:'ocean'})).status,409)
  await api('endpoint', {profile:'skyline', provider:'local', url: local.address+'/demo/v1',
    confirmHost: new URL(local.address).host})
  const before = local.requests.length
  assert.match(await (await post('ask', {...followup, id:randomUUID(), profile:'skyline'})).text(), /保护历史消息/)
  assert.equal(local.requests.length, before)
  const other = await ask({...start, id:randomUUID(),profile:'ocean',prompt:'其他配置',model:'local-test',effort:'low'})
  assert.equal(other.text,'收到，这里是 ocean。')
  assert.equal(local.requests.at(-1).model,'local-test')
  assert.doesNotMatch(local.requests.at(-1).text, /第一次/)
  assert.equal((await post('save', {profile,changes:{headers:{}}})).status,400)
  await api('save', {profile, changes:{model:'other-model',effort:'medium',verbosity:'low'}})
  const edited = await api('settings',{profile})
  assert.equal(edited.model, 'other-model')
  assert.equal(edited.effort, 'medium')
  assert.equal(edited.verbosity, 'low')
  assert.equal((await api('settings',{profile:'ocean'})).model, 'demo-model')
  const resume = await ask(followup)
  assert.equal(resume.ready.resumed, true)
  assert.equal(local.requests.at(-1).model,'other-model')
  assert.match(local.requests.at(-1).text,/第一次/)
  const change = { profile, provider:'local',url:local.address+'/new/v1' }
  assert.equal((await post('endpoint',change)).status,400)
  await api('endpoint',{...change, confirmHost:new URL(local.address).host})
  const count = local.requests.length
  const prevented = await post('ask',followup)
  assert.match(await prevented.text(),/保护历史消息/)
  assert.equal(local.requests.length,count)
  const newThread = await ask({...start, id:randomUUID()})
  assert.equal(newThread.text,'收到，这里是 new。')
  const slow = await post('ask',{...start,id:randomUUID(),prompt:'停止测试'})
  assert.equal((await post('save',{profile,changes:{effort:'low'}})).status,409)
  await slow.body.cancel()
  await api('forget', {id:start.id})
})
