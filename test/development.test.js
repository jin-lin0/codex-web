import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readEvents } from '../public/api.js'
import { Details, failureReason } from '../src/details.js'
import { Approvals } from '../src/approvals.js'
import { client, fixture, toolAction } from './fixture.js'

async function workspace(t,actions) {
  const outputs=[]
  const app=await fixture({respond(e){
    const result=e.payload.input.filter(x=>x.type==='function_call_output').at(-1)
    if (result) outputs.push(result.output)
    const cmd=actions.shift()
    if (cmd) return toolAction(e,'exec_command',{login:false,...(typeof cmd==='string'?{cmd}:cmd)})
  }})
  t.after(()=>app.close())
  const folder=join(await realpath(app.home),'sample')
  await mkdir(folder)
  const {api,post}=await client(app)
  const {project}=await api('project',{path:folder})
  const key={profile:'demo',id:randomUUID()}
  const body={...key,model:'',effort:'',revision:0,route:'',projectId:project.id,prompt:'test project'}
  return {app,folder,key,outputs,api,post,body}
}

test('原生工作区允许 Git、Node 子进程、临时目录和构建缓存清理，阻止工作区外写入及已有敏感路径',
  {skip:process.platform!=='darwin',timeout:30000},async t=>{
    const commands=[
      'git status --short && git --version && node -e "console.log(12345)"',
      'node -e "const fs=require(\'fs\'); const dir=fs.mkdtempSync(process.env.TMPDIR+\'/test-\'); fs.writeFileSync(dir+\'/tmp\',\'ok\'); require(\'child_process\').execSync(\'node -v\'); fs.rmSync(dir,{recursive:true}); console.log(\'tmp-ready\')"',
      'node -e "require(\'fs\').rmSync(\'dist/.vite\',{recursive:true,force:true})"',
      'cat .env; cat nested/.env.production; cat nested/data.pem; echo wrong > ../new-file; echo end'
    ]
    const {post,folder,body,outputs}=await workspace(t,commands)
    await mkdir(join(folder,'dist/.vite'),{recursive:true})
    await mkdir(join(folder,'nested'))
    await writeFile(join(folder,'dist/.vite/cache'),'test')
    for (const name of ['.env','nested/.env.production','nested/data.pem']) await writeFile(join(folder,name),'protected-fixture')
    execFileSync('/usr/bin/git',['init','-q'],{cwd:folder})
    const events=await Array.fromAsync(readEvents((await post('ask',body)).body))
    assert.equal(events.at(-1).type,'done')
    assert.match(outputs[0],/git version/)
    assert.match(outputs[0],/12345/)
    assert.match(outputs[1],/tmp-ready/)
    await assert.rejects(stat(join(folder,'dist/.vite')),{code:'ENOENT'})
    await assert.rejects(stat(join(folder,'../new-file')),{code:'ENOENT'})
    assert.doesNotMatch(outputs[3],/protected-fixture/)
  })

test('按对话获取命令、输出与错误，历史重新打开后仍可查看，归档撤销详情',async t=>{
  const {post,api,body,key}=await workspace(t,['printf "plain-output\\n"; exit 3'])
  const stream=await (await post('ask',body)).text()
  assert.doesNotMatch(stream,/plain-output/)
  const events=stream.trim().split('\n').map(JSON.parse)
  const step=events.find(e=>e.step?.status==='failed').step
  assert.equal(step.exitCode,3)
  assert.equal(step.reason,'命令执行失败')
  const request={...key,detailId:step.detailId}
  const detail=await api('detail',request)
  assert.match(detail.command,/printf/)
  assert.match(detail.output,/plain-output/)
  assert.equal((await post('detail',{...request,id:randomUUID()})).status,404)
  assert.equal((await post('detail',{...request,profile:'ocean'})).status,404)
  const chat=await api('openChat',key)
  const saved=await api('detail',{...key,detailId:chat.messages.at(-1).steps[0].detailId})
  assert.match(saved.command,/printf/)
  assert.match(saved.output,/plain-output/)
  await api('archiveChat',key)
  assert.equal((await post('detail',request)).status,404)
})

test('命令参数和输出过滤凭证，权限拒绝、审批和程序错误分别显示',()=>{
  const store=new Details()
  const key={id:randomUUID(),profile:'demo'}
  const capture=store.capture(key.profile,key.id)
  const get=(command,aggregatedOutput)=>store.read({...key,detailId:capture({type:'commandExecution',command,aggregatedOutput})})
  assert.doesNotMatch(JSON.stringify(get('echo --token fake-sensitive-value','Authorization: Bearer abcdefghijklmnopqrstuvwxyz\nhello')),/fake-sensitive-value|abcdefghijkl/)
  assert.doesNotMatch(get('cat nested/.env.production','secret-content').output,/secret-content/)
  assert.doesNotMatch(get('printenv','secret-content').output,/secret-content/)
  assert.equal(failureReason({status:'declined'}),'审批未通过')
  assert.equal(failureReason({status:'failed',aggregatedOutput:'Command denied by sandbox'}),'沙箱拒绝')
  assert.equal(failureReason({status:'failed',aggregatedOutput:'Error: spawn EPERM'}),'系统或沙箱权限不足')
  assert.equal(failureReason({status:'failed',aggregatedOutput:'WARN .npmrc EPERM\nerror TS2345'}),'命令执行失败')
})

test('原生沙箱外命令必须显示完整命令并单次单独确认，普通同意不能放行',()=>{
  const items=[],replies=[]
  const cwd='/test/example'
  const manager=new Approvals(e=>items.push(e),[cwd],{path:cwd,mode:'workspace',nativeApproval:true})
  function request(extra={}) {
    manager.request({method:'item/commandExecution/requestApproval',id:1,params:{
      itemId:'call',kind:'command',environmentId:'local',command:'pnpm build',cwd,availableDecisions:['accept','cancel'],...extra
    }},data=>replies.push(data))
  }
  request()
  const {requestId,kind,detail}=items.at(-1)
  assert.equal(kind,'outside')
  assert.equal(detail,'pnpm build')
  assert.throws(()=>manager.decide(requestId,'accept'))
  manager.decide(requestId,'acceptOutside')
  assert.deepEqual(replies.pop(),{decision:'accept'})
  assert.throws(()=>manager.decide(requestId,'acceptOutside'))
  for (const input of [{additionalPermissions:{}},{command:'pwd\u202e'},{networkApprovalContext:{}},{kind:'stdin'},{command:'echo sk-abcdefghijklmnop'}]) {
    request(input)
    assert.deepEqual(replies.pop(),{decision:'decline'})
  }
})
