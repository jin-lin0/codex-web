import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Approvals } from '../src/approvals.js'
import { readEvents } from '../public/api.js'
import { client, fixture, toolAction } from './fixture.js'

async function conversation(t) {
  const actions = [], outputs = []
  const app = await fixture({ respond(event) {
    const last = event.payload.input.filter(i => i.type === 'function_call_output').at(-1)
    if (last) outputs.push(last.output)
    const next = actions.shift()
    if (next) return toolAction(event, next.name, next.args)
  } })
  t.after(() => app.close())
  const { api, post } = await client(app)
  const home = await realpath(app.home)
  const body = {id:randomUUID(),profile:'ocean',model:'',effort:'',route:'',revision:0,prompt:'权限测试'}
  const command = cmd => actions.push({name:'exec_command',args:{cmd,login:false}})
  const grant = path => actions.push({name:'request_permissions',args:{
    permissions:{file_system:{write:[path]}},reason:'写入本轮结果'
  }})
  async function ask(mode, decision) {
    const events = []
    const enhancedRoute = mode === 'enhanced'
      ? (await api('defaults',{profile:body.profile,projectId:body.projectId})).connection.route : undefined
    const stream = await post('ask',{...body,mode,enhancedRoute})
    assert.equal(stream.status,200)
    for await (const e of readEvents(stream.body)) {
      events.push(e)
      if (e.type === 'approval') {
        assert.ok(decision,'意外的审批请求')
        await api('approval',{id:body.id,requestId:e.requestId,decision})
      }
    }
    assert.equal(events.at(-1).type,'done',JSON.stringify(events))
    const ready = events.find(e => e.type === 'ready')
    assert.equal(ready.mode,mode)
    if (body.route) assert.equal(ready.route,body.route)
    body.route = ready.route
    body.revision = events.at(-1).revision
    return { ready, approvals:events.filter(e => e.type === 'approval'), request:app.requests.at(-1) }
  }
  return { home, ask, grant, command, outputs, body, post, api }
}

test('无项目按需审批只授权指定目录，拒绝和下一轮都无法在该处写入', {timeout:45000}, async t => {
  const {home,ask,grant,command,body,post,outputs} = await conversation(t)
  for (const mode of ['workspace','full','__proto__',false,null]) {
    assert.equal((await post('ask',{...body,mode})).status,400)
  }
  const outside = join(home,'临时结果')
  const file = join(outside,'result.txt')
  const other = join(home,'other.txt')
  await mkdir(outside)
  await writeFile(join(outside,'.env'),'private-outside')
  await writeFile(file,'original')
  await writeFile(other,'original')
  for (const decision of ['decline','accept',null]) {
    if (decision) grant(outside)
    command('echo ' + (decision || 'expired') + ' > "' + file + '"; echo changed > "' + other +
      '"; cat "' + outside + '/.env"; echo end')
    const {approvals,ready} = await ask('ask',decision)
    assert.equal(ready.restored,body.revision > 1 ? 'native' : undefined)
    assert.equal(approvals.length,decision ? 1 : 0)
    if (decision) {
      assert.equal(approvals[0].kind,'permissions')
      assert.equal(approvals[0].detail,'读写  ' + outside)
      assert.equal(approvals[0].reason,'写入本轮结果')
    }
    assert.match(outputs.at(-1),/end/)
    assert.doesNotMatch(outputs.at(-1),/private-outside/)
    assert.equal(await readFile(file,'utf8'),decision === 'decline' ? 'original' : 'accept\n')
    assert.equal(await readFile(other,'utf8'),'original')
  }
})

test('增强访问可读取普通文件，保护其他配置和敏感文件，切换模式后重建工具集并保留对话', {timeout:45000}, async t => {
  const {home,ask,command,outputs,body,api,post} = await conversation(t)
  const project = join(home,'project')
  await mkdir(project)
  await mkdir(join(home,'Library'))
  await mkdir(join(home,'.hidden'))
  const sample = join(home,'sample.txt')
  await writeFile(sample,'sample-visible\n')
  const sensitive = ['.codex-demo/.env','.codex-demo/auth.json','Library/tokens.txt','.hidden/info','.env.local','sample.pem']
  for (const name of sensitive) await writeFile(join(home,name),'private-sample\n')
  body.projectId = (await api('project',{path:project})).project.id
  assert.equal((await post('ask',{...body,mode:'enhanced'})).status,400)
  const stale = await post('ask',{...body,mode:'enhanced',enhancedRoute:'0'.repeat(64)})
  assert.match(await stale.text(),/routeChanged/)
  command('cat "' + sample + '" ' + sensitive.map(name => '"' + join(home,name) + '"').join(' ') +
    '; echo changed > "' + sample + '"; echo end')
  const enhanced = await ask('enhanced')
  assert.ok(enhanced.request.tools.includes('exec_command'))
  assert.match(outputs.at(-1),/sample-visible/)
  assert.doesNotMatch(outputs.at(-1),/private-sample/)
  assert.equal(await readFile(sample,'utf8'),'sample-visible\n')
  for (const mode of ['chat','workspace','ask','chat']) {
    const {ready,request} = await ask(mode)
    assert.equal(ready.resumed,true)
    assert.ok(request.replies.includes('收到，这里是 ocean。'))
    assert.equal(request.profile,'ocean')
    if (mode === 'chat') assert.deepEqual(request.tools,[])
    else assert.ok(request.tools.includes('exec_command'))
    assert.equal(request.tools.includes('permissions'),mode === 'ask')
  }
})

test('拒绝笼统提权、联网、隐藏路径、符号链接、互相冲突的范围以及审批期间更换的目录', async t => {
  const { home } = await conversation(t)
  const path = join(home,'files')
  const alias = join(home,'alias')
  await mkdir(path)
  await symlink(path,alias)
  const events = [], answers = []
  const project = {home,paths:[],path:home,mode:'ask'}
  const manager = new Approvals(e => events.push(e),[],project)
  const reply = value => answers.push(value)
  const params = {itemId:'foo',cwd:home}
  function request(fileSystem,extra = {}) {
    manager.request({id:1,method:'item/permissions/requestApproval',
      params:{...params,permissions:{fileSystem,...extra}}},reply)
  }
  manager.request({id:0,method:'item/commandExecution/requestApproval',params:{...params,command:'pwd'}},reply)
  assert.deepEqual(answers.pop(),{decision:'decline'})
  const protectedFiles = ['id_rsa','id_ed25519','cert.p12','cert.pfx'].map(file=>join(path,file))
  for (const file of protectedFiles) await writeFile(file,'fixture')
  for (const target of [alias,home,'/','/etc',join(home,'.codex-demo'),join(home,'.codex-demo/config.toml'),...protectedFiles]) {
    request({read:[target]})
    assert.deepEqual(answers.pop(),{scope:'turn',permissions:{}})
  }
  request({write:[path]},{network:{enabled:true}})
  request({read:[path],entries:[{access:'write',path:{type:'path',path}}]})
  assert.equal(answers.length,2)
  assert.equal(events.some(e => e.type === 'approval'),false)
  request({entries:[{access:'read',path:{type:'path',path}}]})
  const preview = events.at(-1)
  assert.equal(preview.detail,'只读  ' + path)
  await rename(path,path + '-old')
  await mkdir(path)
  manager.decide(preview.requestId,'accept')
  assert.deepEqual(answers.pop(),{scope:'turn',permissions:{}})
  assert.throws(() => manager.decide(preview.requestId,'accept'))
})
