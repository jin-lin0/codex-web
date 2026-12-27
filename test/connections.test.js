import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { appendFile, link, mkdir, readFile, realpath, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { client, fixture, projectAction } from './fixture.js'
import { withKeyUpdate, newKeyName } from '../src/credentials.js'
import { cliEnvironment } from '../src/rpc.js'

function question(profile) {
  return { profile, id: randomUUID(), prompt:'隔离测试', history:[], revision:0, route:'', effort:'', model:'' }
}

async function connection(api, profile, apiKey, url) {
  const settings = await api('settings', {profile})
  const {id, route, host} = settings.providers.find(p => p.id === settings.provider)
  return { profile, changes:{}, connection:{ id, route, apiKey, url, confirmHost:new URL(url || host).host } }
}

test('编辑器只打开已登记配置的 config.toml，损坏的 TOML 仍可修复，拒绝共享文件和任意路径', async t => {
  const opened = []
  const local = await fixture({openEditor(file) {
    if (file.includes('.codex-skyline/')) throw new Error('private editor failure ' + file)
    opened.push(file)
  }})
  t.after(() => local.close())
  const {api,post} = await client(local)
  const demo = join(local.home,'.codex-demo','config.toml')
  const original = join(local.home,'.codex','config.toml')
  const broken = 'model = "unterminated'
  await writeFile(demo,broken)
  for (const profile of ['default','demo']) {
    assert.deepEqual(await api('openConfig',{profile}),{ok:true})
  }
  assert.equal(await readFile(demo,'utf8'),broken)
  for (const body of [{profile:'demo',path:original},{profile:'demo',command:'code'}]) {
    assert.equal((await post('openConfig',body)).status,400)
  }
  for (const body of [{},{profile:'../demo'},{profile:'absent'}]) {
    assert.equal((await post('openConfig',body)).status,404)
  }
  await unlink(demo)
  await symlink(original,demo)
  assert.equal((await post('openConfig',{profile:'demo'})).status,409)
  await unlink(demo)
  await link(original,demo)
  assert.equal((await post('openConfig',{profile:'demo'})).status,409)
  const failure = await post('openConfig',{profile:'skyline'})
  assert.equal(failure.status,503)
  assert.doesNotMatch(await failure.text(),/private editor failure|desk-fixture/)
  assert.deepEqual(opened,[original,demo])
})

test('手动编辑配置后，已有对话的下一轮使用新模型，切换地址阻止旧消息重放', async t => {
  const local = await fixture()
  t.after(() => local.close())
  const {api,post} = await client(local)
  const file = join(local.home,'.codex-demo','config.toml')
  const config = await readFile(file,'utf8')
  const body = question('demo')
  for (const model of ['demo-model','editor-model']) {
    if (body.revision) await writeFile(file,config.replace('demo-model',model))
    const stream = await (await post('ask',body)).text()
    const events = stream.trim().split('\n').map(s => JSON.parse(s))
    assert.equal(events.at(-1).type,'done')
    body.route = events.find(e => e.type === 'ready').route
    body.history.push({role:'user',text:'之前的问题'},{role:'assistant',text:'之前的回答'})
    body.revision++
    assert.equal(local.requests.at(-1).model,model)
  }
  assert.match(local.requests.at(-1).text,/之前的回答/)
  await writeFile(file,config.replace('/demo/v1','/another/v1'))
  // Saving a model after an external route change must not revalidate an old thread.
  await api('save',{profile:'demo',changes:{model:'new-model'}})
  assert.match(await (await post('ask',body)).text(),/routeChanged/)
  assert.equal(local.requests.length,2)
})

test('两份配置使用同一服务商 ID 仍各自认证，换 Key 后不重放历史，清除仅影响当前配置', async t => {
  const sent = []
  const local = await fixture({ onRequest: req => sent.push([req.url, req.headers.authorization]) })
  t.after(() => local.close())
  const {api, post} = await client(local)
  const file = join(local.home,'.codex-demo','.env')
  await writeFile(file,'OTHER_VAR=untouched\n', {mode:0o600})
  for (const profile of ['demo','ocean']) {
    const body = await connection(api, profile, 'sk-test-' + profile)
    const result = await api('save',body)
    assert.equal(result.saved,true)
    assert.doesNotMatch(JSON.stringify(result),/sk-test/)
    const settings = await api('settings',{profile})
    assert.equal(settings.providers.find(p=>p.id==='local').keyMode, 'saved')
    assert.doesNotMatch(JSON.stringify(settings), /sk-test|DESK_|\/v1/)
    const list = await api('models',{profile})
    assert.equal(list.source,'gateway')
    assert.ok(list.models.includes('sample-'+profile))
    assert.deepEqual(sent.at(-1),['/'+profile+'/v1/models','Bearer sk-test-'+profile])
    assert.equal((await post('save',body)).status,409)
  }
  assert.equal((await stat(file)).mode & 0o777,0o600)
  assert.doesNotMatch(await readFile(join(local.home,'.codex-demo','config.toml'),'utf8'),/sk-test/)
  const first = question('demo')
  const [a,b] = await Promise.all([first,question('ocean')].map(async body=>(await post('ask',body)).text()))
  assert.match(a,/"type":"done"/)
  assert.match(b,/"type":"done"/)
  assert.doesNotMatch(a+b,/sk-test/)
  for(const profile of ['demo','ocean']) {
    assert.deepEqual(sent.find(([path])=>path==='/'+profile+'/v1/responses'),['/'+profile+'/v1/responses','Bearer sk-test-'+profile])
  }
  const route = a.trim().split('\n').map(line=>JSON.parse(line)).find(e=>e.type==='ready').route
  const before = sent.length
  const changeUrl = await connection(api, 'demo', undefined, local.address+'/other/v1')
  assert.equal((await post('save',changeUrl)).status,400)
  assert.equal((await post('endpoint',{profile:'demo',provider:'local',url:local.address+'/new/v1',confirmHost:new URL(local.address).host})).status,409)
  await api('save',await connection(api,'demo','sk-rotated'))
  assert.match(await (await post('ask',{...first,route,revision:1})).text(),/保护历史消息/)
  assert.equal(sent.length, before)
  await api('models',{profile:'demo'})
  assert.equal(sent.at(-1)[1],'Bearer sk-rotated')
  await api('save',await connection(api,'demo',null))
  assert.equal(await readFile(file,'utf8'),'OTHER_VAR=untouched\n')
  await api('models',{profile:'demo'})
  assert.equal(sent.at(-1)[1],undefined)
  await api('models',{profile:'ocean'})
  assert.equal(sent.at(-1)[1],'Bearer sk-test-ocean')
})

test('同一中转的两份配置交替切换模型，原线程只用自己的 Key，凭证文件保持不变', async t => {
  const sent = []
  const local = await fixture({ onRequest: req => sent.push([req.url, req.headers.authorization]) })
  t.after(() => local.close())
  const {api,post} = await client(local)
  const chats = [question('default'), question('demo')]
  const originals = new Map()
  for (const { profile } of chats) {
    const home = join(local.home, profile === 'default' ? '.codex' : '.codex-' + profile)
    const auth = join(home,'auth.json')
    await writeFile(auth, JSON.stringify({OPENAI_API_KEY:'sk-cli-' + profile}), {mode:0o600})
    await api('save',await connection(api,profile,'sk-web-' + profile,local.address + '/shared/v1'))
    for (const file of [auth, join(home,'.env')]) originals.set(file, await readFile(file))
  }
  for (const step of ['initial','temporary','persisted']) {
    for (const chat of chats) {
      const {profile} = chat
      if (step === 'persisted') {
        const {version} = await api('settings',{profile})
        await api('save',{profile,version,changes:{model:'saved-' + profile,effort:'low'}})
      }
      chat.model = step === 'temporary' ? 'temporary' : ''
      chat.prompt = profile + '-' + step
      const stream = await (await post('ask',chat)).text()
      assert.doesNotMatch(stream,/sk-web-|sk-cli-/)
      const events = stream.trim().split('\n').map(line => JSON.parse(line))
      assert.equal(events.at(-1).type,'done')
      assert.equal(events[0].fresh, step === 'initial')
      assert.deepEqual(sent.pop(),['/shared/v1/responses','Bearer sk-web-' + profile])
      const request = local.requests.at(-1)
      assert.equal(request.model, step === 'persisted' ? 'saved-' + profile : chat.model || 'demo-model')
      assert.ok(request.text.includes(profile + '-initial'))
      assert.ok(!request.text.includes(profile === 'demo' ? 'default-initial' : 'demo-initial'))
      chat.route = events.find(e=>e.type === 'ready').route
      chat.revision++
      chat.history.push({role:'user',text:chat.prompt},{role:'assistant',text:'已收到'})
      for (const [file,original] of originals) assert.deepEqual(await readFile(file), original)
    }
  }
  assert.equal(sent.length,0)
})

test('新配置先预览再落盘，两份独立配置分别使用各自的地址、Key、模型和推理强度', async t => {
  const sent = []
  const local = await fixture({onRequest:req => sent.push([req.url,req.headers.authorization])})
  t.after(() => local.close())
  const {api, post} = await client(local)
  const original = join(local.home,'.codex-demo','config.toml')
  const before = await readFile(original,'utf8')
  const draft = profile => ({
    profile, changes:{model:'sample-' + profile,effort:profile === 'alpha' ? 'low' : 'high'},
    connection:{url:local.address + '/' + profile + '/v1', confirmHost:new URL(local.address).host,apiKey:'sk-' + profile}
  })
  const a = draft('alpha')
  for (const preview of [{...a.connection,confirmHost:'other'}, {...a.connection,route:'old'}, {}]) {
    assert.equal((await post('models',{preview})).status,400)
  }
  assert.equal(sent.length,0)
  assert.ok((await api('models',{preview:a.connection})).models.includes('sample-alpha'))
  assert.deepEqual(sent.pop(),['/alpha/v1/models','Bearer sk-alpha'])
  for (const bad of [
    {...a,changes:{model:'--bad'}}, {...a,changes:{provider:'local'}},
    {...a,connection:{...a.connection,apiKey:'x\nBAD=1'}}, {...a,connection:{...a.connection,confirmHost:'other'}}
  ]) assert.equal((await post('createProfile',bad)).status,400)
  assert.ok(!(await api('profiles')).profiles.includes('alpha'))
  assert.equal((await post('createProfile',{...a,profile:'demo'})).status,409)
  const pair = await Promise.all([post('createProfile',a),post('createProfile',a)])
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,409])
  await api('createProfile',draft('beta'))
  for (const profile of ['alpha','beta']) {
    const {provider,providers,model,effort} = await api('settings',{profile})
    assert.equal(providers.find(p=>p.id===provider).keyMode,'saved')
    assert.deepEqual({model,effort},draft(profile).changes)
    const dir = join(local.home,'.codex-' + profile)
    assert.match(await readFile(join(dir,'.env'),'utf8'),new RegExp('=sk-' + profile + '\\n$'))
    assert.doesNotMatch(await readFile(join(dir,'config.toml'),'utf8'),/sk-alpha|sk-beta/)
    assert.match(await (await post('ask',question(profile))).text(),/"type":"done"/)
    assert.deepEqual(sent.at(-1),['/'+profile+'/v1/responses','Bearer sk-'+profile])
    assert.equal(local.requests.at(-1).model,model)
  }
  assert.equal(await readFile(original,'utf8'),before)
})

test('新建独立配置与 API 连接，预览只使用显式输入的 Key，校验主机和模型', async t => {
  const sent = []
  const local = await fixture({onRequest:req=>sent.push(req.headers.authorization),
    models: (req,res) => res.end(JSON.stringify({data:[{id:'model-b'},{id:'model-a'},{id:'model-a'},
      {id:'sk-test'},{id:'<html>'},{id:'test-secret'}, {id:'foo',private:'secret'}]}))})
  t.after(()=>local.close())
  const {api,post} = await client(local)
  const profile = 'new-demo'
  assert.equal((await post('createProfile',{profile:'../new'})).status,400)
  await api('createProfile',{profile})
  assert.ok((await api('profiles')).profiles.includes(profile))
  assert.equal((await post('createProfile',{profile})).status,409)
  const url = local.address+'/new/v1/'
  const preview = {url, apiKey:'test-secret', confirmHost:new URL(url).host}
  assert.equal((await post('models',{profile,preview:{...preview,confirmHost:'other'}})).status,400)
  assert.equal(sent.length,0)
  assert.deepEqual(await api('models',{profile,preview}),{source:'gateway',models:['foo','model-a','model-b']})
  assert.equal(sent[0], 'Bearer test-secret')
  const body = {profile,changes:{model:'model-a',effort:'medium'},connection:{create:true,name:'测试 API',...preview}}
  assert.equal((await post('save',{...body,connection:{...body.connection,apiKey:'key\nOTHER=1'}})).status,400)
  await api('save',body)
  const saved = await api('settings',{profile})
  assert.equal(saved.model,'model-a')
  assert.equal(saved.providers.find(p=>p.id===saved.provider).name,'测试 API')
  assert.equal(saved.providers.find(p=>p.id==='openai').editable,false)
  assert.match(await (await post('ask',question(profile))).text(),/"type":"done"/)
  assert.equal(sent.at(-1),'Bearer test-secret')
  assert.equal(local.requests.at(-1).profile,'new')
  assert.equal(local.requests.at(-1).model,'model-a')
})

test('不继承启动终端的任意凭证，拒绝共享凭证，写入失败时恢复原文件', async t => {
  assert.deepEqual(cliEnvironment({PATH:'bin',HOME:'home',CODEX_ACCESS_TOKEN:'x',CODEX_HOME:'y',
    OPENAI_API_KEY:'t',OPENAI_BASE_URL:'other',ARBITRARY_VARIABLE:'other'}),
    {PATH:'bin',HOME:'home',CODEX_PROFILE_NO_UPDATE_CHECK:'1'})
  const sent = []
  const local = await fixture({env:{ARBITRARY_VARIABLE:'inherited'},onRequest:req=>sent.push(req.headers.authorization)})
  t.after(()=>local.close())
  const {post,api} = await client(local)
  const home = join(local.home,'.codex-demo')
  const path = join(home,'.env')
  await appendFile(join(home,'config.toml'),'env_key = "ARBITRARY_VARIABLE"\n')
  assert.doesNotMatch(await (await post('ask',question('demo'))).text(),/"type":"done"/)
  assert.equal(sent.length,0)
  await writeFile(path,'ARBITRARY_VARIABLE=profile-only\n',{mode:0o600})
  await withKeyUpdate(home,null,newKeyName('demo','local','test'),'test-key',async()=>{throw Error('rejected')})
    .then(()=>assert.fail(),error=>assert.equal(error.message,'rejected'))
  assert.equal(await readFile(path,'utf8'),'ARBITRARY_VARIABLE=profile-only\n')
  assert.match(await (await post('ask',question('demo'))).text(),/"type":"done"/)
  assert.equal(sent[0],'Bearer profile-only')
  await symlink(path,join(local.home,'.codex-ocean','.env'))
  assert.equal((await post('settings',{profile:'ocean'})).status,409)
  await link(path,join(local.home,'.codex-skyline','auth.json'))
  await assert.rejects(api('models',{profile:'skyline'}),/共享链接/)
  await assert.rejects(api('settings',{profile:'demo'}),/共享链接/)
})

test('中转重定向不跟随，失败回退到 CLI，不展示服务商报错正文', async t=>{
  const paths=[]
  const local=await fixture({models:(req,res)=>{
    paths.push(req.url)
    res.writeHead(302,{Location:'/do-not-follow/models'}).end('sensitive text')
  }})
  t.after(()=>local.close())
  const {api}=await client(local)
  const list=await api('models',{profile:'demo'})
  assert.deepEqual(paths,['/demo/v1/models'])
  assert.equal(list.source,'cli')
  assert.ok(list.warning)
  assert.doesNotMatch(JSON.stringify(list),/sensitive text/)
})

test('同一配置的两个服务商使用不同 Key，预览不带原 Key，手动改地址后拒绝旧凭证', async t => {
  const sent = []
  const local = await fixture({onRequest:req=>sent.push([req.url,req.headers.authorization])})
  t.after(()=>local.close())
  const {api,post} = await client(local)
  const profile = 'demo'
  const confirmHost = new URL(local.address).host
  const url = local.address + '/second/v1'
  await api('save',await connection(api, profile, 'sk-first'))
  await api('models',{profile, provider:'local', preview:{url,confirmHost}})
  assert.deepEqual(sent.at(-1),['/second/v1/models',undefined])
  await api('save',{profile,changes:{},connection:{create:true,name:'Second',url,confirmHost,apiKey:'sk-second'}})
  const {provider} = await api('settings',{profile})
  await api('models',{profile,provider:'local'})
  assert.deepEqual(sent.at(-1),['/demo/v1/models','Bearer sk-first'])
  await api('models',{profile,provider})
  assert.deepEqual(sent.at(-1),['/second/v1/models','Bearer sk-second'])
  await api('save',{profile,changes:{provider:'local'}})
  assert.match(await (await post('ask',question(profile))).text(),/"type":"done"/)
  assert.deepEqual(sent.at(-1),['/demo/v1/responses','Bearer sk-first'])
  const before = sent.length
  const config = join(local.home,'.codex-demo','config.toml')
  await writeFile(config,(await readFile(config,'utf8')).replace('/demo/v1','/changed/v1'))
  assert.equal((await post('models',{profile})).status,409)
  assert.match(await (await post('ask',question(profile))).text(),/不匹配/)
  assert.equal(sent.length,before)
  await api('save', await connection(api,profile,'sk-updated'))
  await api('models',{profile})
  assert.deepEqual(sent.at(-1),['/changed/v1/models','Bearer sk-updated'])
})

test('外部认证只允许通过 CLI 列模型，不能把原认证随地址转给其他站点', async t=>{
  const sent = []
  const local=await fixture({onRequest:req=>sent.push(req.url)})
  t.after(()=>local.close())
  const {api,post}=await client(local)
  const profile = 'demo'
  await appendFile(join(local.home,'.codex-demo','config.toml'),'requires_openai_auth = true\n')
  const {providers} = await api('settings',{profile})
  assert.equal(providers.find(p=>p.id==='local').editable,false)
  assert.equal((await api('models',{profile})).source,'cli')
  const change = await connection(api,profile,'sk-test',local.address+'/new/v1')
  assert.equal((await post('save',change)).status,409)
  assert.equal(sent.length,0)
})

test('项目切模型保留工具结果和项目默认值，工作区命令不继承 API Key', async t => {
  const requests = []
  let output
  const local = await fixture({
    onRequest: req => requests.push([req.url, req.headers.authorization]),
    respond(event) {
      if (event.n === 1) return projectAction(event, 'keyScope')
      output = event.payload.input.find(item => item.type === 'function_call_output')?.output
    }
  })
  t.after(() => local.close())
  const {api, post} = await client(local)
  const path = join(await realpath(local.home), 'trusted')
  await mkdir(join(path,'.codex'), {recursive:true})
  await appendFile(join(local.home,'.codex-demo','config.toml'), '\n[projects."' + path + '"]\ntrust_level="trusted"\n')
  await writeFile(join(path,'.codex','config.toml'), [
    'model="project-model"', 'model_reasoning_effort="low"',
    '[model_providers.local]', 'name="Project"', 'base_url="'+local.address+'/project/v1"', 'wire_api="responses"'
  ].join('\n'))
  await api('save', await connection(api, 'demo', 'sk-scope'))
  const {project} = await api('project',{path})
  const defaults = await api('defaults',{profile:'demo',projectId:project.id})
  assert.equal(defaults.model,'project-model')
  assert.equal(defaults.effort,'low')
  const body = {...question('demo'),projectId:project.id}
  for (const model of ['', 'temporary', '']) {
    if (model) await api('save',{profile:'demo',version:defaults.version,changes:{model,effort:'high'}})
    const stream = await (await post('ask',{...body,model})).text()
    assert.doesNotMatch(stream,/sk-scope/)
    const events = stream.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.at(-1).type,'done')
    const ready = events.find(e => e.type === 'ready')
    assert.equal(ready.resumed,false)
    assert.equal(ready.effort,defaults.effort)
    assert.equal(local.requests.at(-1).model,model || defaults.model)
    assert.match(output,/key-absent/)
    body.route = ready.route
    body.revision++
    body.history.push({role:'user',text:body.prompt},{role:'assistant',text:'之前的回答'})
  }
  assert.equal(requests.length,4)
  for (const req of requests) assert.deepEqual(req,['/demo/v1/responses','Bearer sk-scope'])
})

test('显示 CLI 实际设置，返回值不含其他配置或私有请求头', async t => {
  const local = await fixture()
  t.after(() => local.close())
  const {api,post} = await client(local)
  const profile = 'demo'
  const path = join(local.home,'.codex-demo','config.toml')
  await writeFile(path, (await readFile(path,'utf8')).replace('effort = "high"','effort = "ultra"\nmodel_verbosity = "medium"')
    + '\n[model_providers.local.http_headers]\nX-Demo = "private-test-header"\n')
  assert.deepEqual(await api('defaults',{profile}), {model:'demo-model',effort:'ultra',writable:true})
  const settings = await api('settings',{profile})
  assert.equal(settings.verbosity,'medium')
  assert.equal(settings.effort,'ultra')
  assert.equal(settings.providers.find(p => p.id === 'local').editable, false)
  assert.equal((await post('endpoint',{profile,provider:'local',url:local.address+'/other/v1',
    confirmHost:new URL(local.address).host})).status,409)
  assert.doesNotMatch(JSON.stringify(settings), /private-test-header|X-Demo|http_headers|model_providers|origins|layers/)
  assert.equal((await post('config/read',{profile})).status,404)
})

test('设置摘要按配置隔离，终端改动立即失效，过期表单不能覆盖新凭证或默认值', async t => {
  const local = await fixture()
  t.after(() => local.close())
  const {api,post} = await client(local)
  const profile = 'demo'
  const [before, again] = await Promise.all([api('settings',{profile}),api('settings',{profile})])
  assert.deepEqual(before,again)
  assert.notEqual(before.version,(await api('settings',{profile:'ocean'})).version)
  const connectionBody = await connection(api,profile,'sk-test-stale')
  const dir = join(local.home,'.codex-demo')
  const path = join(dir,'config.toml')
  await writeFile(path,(await readFile(path,'utf8')).replace('demo-model','from-terminal'))
  const latest = await api('settings',{profile})
  assert.equal(latest.model,'from-terminal')
  assert.notEqual(before.version,latest.version)
  const stale = await post('save',{...connectionBody,version:before.version})
  assert.equal(stale.status,409)
  assert.equal((await stale.json()).code,'staleConfig')
  await assert.rejects(readFile(join(dir,'.env')),{code:'ENOENT'})
  await api('save',{profile,version:latest.version,changes:{model:'fresh'}})
  assert.equal((await api('settings',{profile})).model,'fresh')
  const fresh = await api('settings',{profile,refresh:true})
  await writeFile(join(dir,'.env'),'OTHER=another-value\n')
  assert.equal((await post('save',{...connectionBody,version:fresh.version})).status,409)
  assert.equal((await api('settings',{profile:'ocean'})).model,'demo-model')
  assert.equal(await readFile(join(dir,'.env'),'utf8'),'OTHER=another-value\n')
})
