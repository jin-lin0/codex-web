import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises'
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
    const confirmation={}
    if (mode==='enhanced' || mode==='full') {
      const {profile,projectId}=body
      const defaults=await api(projectId?'defaults':'settings',{profile,projectId})
      confirmation[mode+'Route']=(defaults.connection || defaults.providers.find(p=>p.id===defaults.provider)).route
    }
    const stream = await post('ask',{...body,mode,...confirmation})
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
    return { ready, approvals:events.filter(e => e.type === 'approval'), warnings:events.filter(e=>e.type==='warning'), request:app.requests.at(-1) }
  }
  return { home, ask, grant, command, outputs, body, post, api, actions, address:app.address }
}

test('无沙箱校验独立的服务商路由，允许联网和读写模拟敏感文件，切回增强访问立即收回权限', {timeout:45000}, async t=>{
  const {home,body,post,api,command,ask,outputs,address}=await conversation(t)
  const project=join(home,'project')
  await mkdir(project)
  body.projectId=(await api('project',{path:project})).project.id
  const {profile,projectId}=body
  const fullRoute=(await api('defaults',{profile,projectId})).connection.route
  assert.equal((await post('ask',{...body,mode:'full',enhancedRoute:fullRoute})).status,400)
  assert.match(await (await post('ask',{...body,mode:'full',fullRoute:'0'.repeat(64)})).text(),/routeChanged/)
  const file=join(home,'.env.test')
  await writeFile(file,'fixture-only')
  await ask('workspace')
  command('cat "'+file+'"; echo updated > "'+file+'"; curl -fsS '+address+'/demo/v1/models')
  const result=await ask('full')
  assert.equal(result.ready.restored,'native')
  assert.match(outputs.at(-1),/fixture-only/)
  assert.match(outputs.at(-1),/demo-model/)
  assert.equal((await api('openChat',{id:body.id,profile})).mode,undefined)
  command('echo blocked > "'+file+'"; echo finished')
  await ask('enhanced')
  assert.equal(await readFile(file,'utf8'),'updated\n')
  const previous=await api('policy',{profile})
  await api('policy',{profile,version:previous.version,policy:{...previous.policy,workspaceOnly:true}})
  assert.match(await (await post('ask',{...body,mode:'full',fullRoute})).text(),/只允许工作区/)
})

test('无沙箱支持不挂载项目的对话',async t=>{
  const {home,ask,command}=await conversation(t)
  const file=join(home,'.env.sample')
  command('echo sample > "'+file+'"')
  await ask('full')
  assert.equal(await readFile(file,'utf8'),'sample\n')
})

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

test('增强访问允许普通隐藏目录和工作区外写入，保护凭证，切换模式后收回权限', {timeout:45000}, async t => {
  const {home,ask,command,outputs,body,api,post,address} = await conversation(t)
  const project = join(home,'project')
  await mkdir(project)
  await mkdir(join(home,'Library'))
  await mkdir(join(home,'.hidden'))
  const sample = join(home,'sample.txt')
  await writeFile(sample,'sample-visible\n')
  await writeFile(join(home,'.hidden/info'),'normal-hidden\n')
  await mkdir(join(home,'.ssh'))
  await mkdir(join(project,'nested'))
  const sensitive = ['.codex-demo/.env','.codex-demo/auth.json','.codex-demo/test-record','Library/tokens.txt','.ssh/custom','.env.local','sample.pem','project/nested/.env.test']
  for (const name of sensitive) await writeFile(join(home,name),'private-sample\n')
  body.projectId = (await api('project',{path:project})).project.id
  assert.equal((await post('ask',{...body,mode:'enhanced'})).status,400)
  const stale = await post('ask',{...body,mode:'enhanced',enhancedRoute:'0'.repeat(64)})
  assert.match(await stale.text(),/routeChanged/)
  command('cat "' + sample + '" "' + join(home,'.hidden/info') + '" ' + sensitive.map(name => '"' + join(home,name) + '"').join(' ') +
    '; echo changed > "' + sample + '"; echo changed > nested/.env.test; curl -fsS '+address+'/demo/v1/models; echo end')
  const enhanced = await ask('enhanced')
  assert.ok(enhanced.request.tools.includes('exec_command'))
  assert.match(outputs.at(-1),/sample-visible/)
  assert.match(outputs.at(-1),/normal-hidden/)
  assert.match(outputs.at(-1),/demo-model/)
  assert.doesNotMatch(outputs.at(-1),/private-sample/)
  assert.equal(await readFile(sample,'utf8'),'changed\n')
  assert.equal(await readFile(join(project,'nested/.env.test'),'utf8'),'private-sample\n')
  for (const mode of ['chat','workspace','ask','chat']) {
    if (mode==='workspace') command('echo not-allowed > "'+sample+'"; echo finished')
    const {ready,request} = await ask(mode)
    assert.equal(await readFile(sample,'utf8'),'changed\n')
    assert.equal(ready.resumed,true)
    assert.ok(request.replies.includes('收到，这里是 ocean。'))
    assert.equal(request.profile,'ocean')
    if (mode === 'chat') assert.deepEqual(request.tools,[])
    else assert.ok(request.tools.includes('exec_command'))
    assert.equal(request.tools.includes('permissions'),mode === 'ask')
  }
})

test('增强访问默认拒绝，敏感文件每次审批只放行指定的项目文件和操作', {timeout:45000}, async t=>{
  const {home,ask,command,outputs,body,api,post,actions}=await conversation(t)
  const dir=join(home,'files')
  await mkdir(dir)
  const file=join(dir,'.env')
  await writeFile(file,'name=test-data\n')
  await writeFile(join(dir,'.env.other'),'other-value\n')
  body.projectId=(await api('project',{path:dir})).project.id
  const {profile}=body
  const initial=await api('policy',{profile})
  assert.equal(initial.policy.sensitiveFiles,'deny')
  const save=(value,source)=>api('policy',{profile,version:source.version,policy:{...source.policy,sensitiveFiles:value}})
  assert.equal((await post('policy',{profile,version:initial.version,policy:{sensitiveFiles:'allow'}})).status,400)
  command('cat .env; echo done')
  const first=await ask('enhanced')
  assert.equal(first.request.tools.includes('request_project_file'),false)
  assert.doesNotMatch(outputs.at(-1),/test-data/)
  const saved=await save('ask',initial)
  assert.equal((await api('policy',{profile:'demo'})).policy.sensitiveFiles,'deny')
  command('cat .env; echo done')
  const existing=await ask('enhanced')
  assert.equal(existing.ready.rotated,false)
  assert.equal(existing.ready.sensitiveTool,false)
  assert.ok(existing.warnings.some(e=>e.message.includes('交接到新线程')))
  assert.doesNotMatch(outputs.at(-1),/test-data/)
  body.handoff=true
  const request=(params={})=>actions.push({name:'request_project_file',args:{path:file,reason:'核对测试文件',operation:'read',...params}})
  request()
  const result=await ask('enhanced','acceptSensitive')
  delete body.handoff
  assert.equal(result.ready.sensitiveTool,true)
  assert.equal(result.approvals[0]?.kind,'sensitive')
  assert.equal(result.approvals[0].detail,file)
  assert.doesNotMatch(JSON.stringify(result.approvals),/test-data/)
  assert.match(outputs.at(-1),/test-data/)
  assert.equal((await post('approval',{id:body.id,requestId:result.approvals[0].requestId,decision:'acceptSensitive'})).status,409)
  request()
  await ask('enhanced','decline')
  assert.doesNotMatch(outputs.at(-1),/test-data/)
  request({operation:'replace',before:'test-data',after:'updated-data'})
  await ask('enhanced','acceptSensitive')
  assert.equal(await readFile(file,'utf8'),'name=updated-data\n')
  command('cat .env .env.other; echo done')
  await ask('enhanced')
  assert.doesNotMatch(outputs.at(-1),/updated-data|other-value/)
  await save('deny',saved)
  request()
  await ask('enhanced')
  assert.doesNotMatch(outputs.at(-1),/updated-data/)
})

test('未挂载项目的增强访问允许主目录普通文件，不会确认沙箱外重试',async t=>{
  const {home,ask,command,actions,outputs}=await conversation(t)
  const file=join(home,'extra.txt')
  command('echo allowed > "'+file+'"; cat "'+file+'"')
  await ask('enhanced')
  assert.equal(await readFile(file,'utf8'),'allowed\n')
  actions.push({name:'exec_command',args:{cmd:'echo should-not-run > "'+file+'"',sandbox_permissions:'require_escalated',justification:'fixture'}})
  await ask('enhanced')
  assert.equal(await readFile(file,'utf8'),'allowed\n')
  assert.ok(outputs.length>=2)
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

test('敏感文件审批拒绝越界、链接、目录、通用确认及审批期间更换的文件',async t=>{
  const {home}=await conversation(t)
  const path=join(home,'project')
  await mkdir(path)
  const project={home,path,paths:[path],mode:'enhanced',sensitiveFiles:'ask',sensitiveTool:true,nativeApproval:true}
  const events=[],replies=[]
  const manager=new Approvals(e=>events.push(e),[path],project)
  const send=target=>manager.request({id:1,method:'item/tool/call',params:{tool:'request_project_file',
    callId:'test',arguments:{path:target,operation:'read',reason:'read one test config'}}},r=>replies.push(r))
  const file=join(path,'.env')
  await writeFile(file,'first-data')
  await writeFile(join(home,'.env'),'outside-data')
  await writeFile(join(path,'normal'),'ordinary')
  await symlink(file,join(path,'link.key'))
  await link(file,join(path,'hard.key'))
  await mkdir(join(path,'folder.key'))
  for (const target of [file,join(path,'link.key'),join(home,'.env'),join(path,'normal'),join(path,'folder.key')]) {
    send(target)
    assert.equal(replies.pop().success,false)
  }
  assert.equal(events.length,0)
  await rename(file,join(path,'old'))
  await writeFile(file,'second-data')
  send(file)
  const pending=events.at(-1)
  assert.equal(pending.kind,'sensitive')
  assert.throws(()=>manager.decide(pending.requestId,'accept'))
  assert.throws(()=>manager.decide(pending.requestId,'acceptOutside'))
  await rename(file,join(path,'other'))
  await writeFile(file,'changed-data')
  manager.decide(pending.requestId,'acceptSensitive')
  assert.equal(replies.at(-1).success,false)
  assert.doesNotMatch(JSON.stringify([events,replies]),/first-data|second-data|changed-data/)
  for(const policy of ['deny','ask']) {
    project.sensitiveFiles=policy
    manager.request({id:2,method:'item/commandExecution/requestApproval',params:{
      itemId:'any',kind:'command',environmentId:'local',command:'pnpm build',cwd:path,availableDecisions:['accept','decline']
    }},r=>replies.push(r))
    assert.deepEqual(replies.pop(),{decision:'decline'})
  }
})
