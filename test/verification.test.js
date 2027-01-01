import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readEvents } from '../public/api.js'
import { Goal } from '../src/goal.js'
import { Verification, verificationNote } from '../src/verification.js'
import { fixture, client, replyText, toolAction } from './fixture.js'

function recordCheck(record,command,exitCode,aggregatedOutput='',version='v1',changed=false) {
  const check=new Verification()
  const item={type:'commandExecution',id:'run',command}
  check.observe('item/started',item)
  if (exitCode!=null) check.observe('item/completed',{...item,status:exitCode===0?'completed':'failed',exitCode,aggregatedOutput})
  return check.finish(record,version,changed)
}

test('验证以实际命令状态为准，保留中断和待核项，不转发参数或原始输出',()=>{
  const record={revision:10}
  recordCheck(record,'pnpm test --filter fixture-private',1,'secret output\n Tests  4 failed | 2238 passed (2242)')
  recordCheck(record,'pnpm build',0)
  recordCheck(record,'pnpm build',-1)
  recordCheck(record,'export PATH="$HOME/bin:$PATH"\nD=/private/tmp/old\npnpm build > "$D/build.log" 2>&1; code=$?; exit $code')
  recordCheck(record,'.venv/bin/python -B -m unittest discover -v',0,'Ran 147 tests in 2.53s\n\nOK')
  recordCheck(record,'npm run lint || true',0)
  recordCheck(record,'cat /tmp/old.log',0,'构建成功')
  assert.equal(record.verification.length,5)
  const note=verificationNote(record.verification,'v2')
  assert.match(note,/测试 失败，退出码 1，通过 2238 项、失败 4 项/)
  assert.match(note,/构建 中断/)
  assert.match(note,/构建（组合命令） 未取得最终结果/)
  assert.match(note,/通过 147 项、失败 0 项 · 目录已变更/)
  assert.doesNotMatch(note,/构建 成功|静态检查.*成功/)
  assert.doesNotMatch(JSON.stringify(record),/secret output|fixture-private|private\/tmp/)
  assert.match(verificationNote(record.verification),/版本未核实/)
  assert.equal(recordCheck(record,'pnpm test',0,'','v2',true).signature,undefined)
  for(let i=0;i<25;i++) recordCheck(record,'pnpm test '+i,0)
  assert.equal(record.verification.length,16)
})

test('持续优化只针对重复的验证证据请独立分析，改动、用户补充和不同检查可继续',()=>{
  const goal=new Goal('继续打磨',100,true)
  const finish=key=>goal.finish({state:'continue',text:'正在修复'},false,false,key).state
  for(const key of ['a','b',undefined,'b','c','b']) assert.equal(finish(key),'continue')
  assert.equal(finish('c'),'analyze')
  assert.ok(goal.repeatedChecks)
  assert.equal(finish('b'),'continue')
  assert.equal(finish('b'),'continue')
  goal.update('重复验证稳定性')
  assert.equal(finish('b'),'continue')
  assert.equal(finish('b'),'continue')
  assert.equal(finish('b'),'analyze')
  goal.used=goal.limit
  assert.equal(finish('b'),'limit')
})

test('多次浏览器验证不挤掉构建结果，换目录的命令不冒充当前项目的验证',()=>{
  const record={revision:0}
  recordCheck(record,'pnpm build',0)
  const check=new Verification({paths:['/project']})
  for (let i=0;i<40;i++) check.observe('item/completed',{type:'dynamicToolCall',id:'p'+i,tool:'browser_check',
    arguments:{html:'private-'+i},status:'completed',success:true})
  check.finish(record,'v1',false)
  assert.equal(record.verification.filter(r=>r.kind==='browser').length,4)
  assert.equal(record.verification[0].kind,'build')
  assert.doesNotMatch(JSON.stringify(record),/private-/)
  const result=recordCheck(record,'cd outside && pnpm test',0)
  assert.match(result.note,/版本未核实/)
  assert.equal(result.signature,undefined)
})

test('真实验证跨服务重启交接，标出工作区变更，不误用旧版结果',async t=>{
  const app=await fixture({respond:e=>e.n===1 ? toolAction(e,'exec_command',{cmd:'node --test sample.test.js',login:false}) : replyText(e,'结束')})
  t.after(()=>app.close())
  const path=join(app.home,'project')
  await mkdir(path)
  await writeFile(join(path,'sample.test.js'),'console.log("fixture-proof-only")')
  let {api,post}=await client(app)
  const profile='demo',id=randomUUID()
  const projectId=(await api('project',{path})).project.id
  const fullRoute=(await api('defaults',{profile,projectId})).connection.route
  const body={id,profile,projectId,mode:'full',fullRoute,model:'',effort:'',revision:0,route:'',prompt:'验证'}
  const send=async()=>Array.fromAsync(readEvents((await post('ask',body)).body))
  const first=await send()
  assert.equal(first.at(-1).type,'done')
  const record=JSON.parse(await readFile(join(app.home,'.codex-demo','web-threads',id+'.json'),'utf8'))
  assert.equal(record.verification[0].state,'ok')
  assert.ok(record.verification[0].version)
  await app.restart()
  ;({api,post}=await client(app))
  assert.equal((await api('project',{path})).project.id,projectId)
  await writeFile(join(path,'sample.test.js'),'throw Error("new version")')
  Object.assign(body,{revision:first.at(-1).revision,route:first.find(e=>e.type==='ready').route,handoff:true,prompt:'交接'})
  const next=await send()
  assert.equal(next.at(-1).type,'done',JSON.stringify(next.at(-1)))
  assert.match(app.requests.at(-1).text,/测试 成功，退出码 0.*目录已变更/)
  assert.doesNotMatch(app.requests.at(-1).text,/fixture-proof-only/)
  const history=await api('openChat',{profile,id})
  assert.match(history.messages.at(-2).handoffNote.text,/目录已变更/)
})

test('同一工作区连续三轮相同测试触发一次独立建议，按原预算继续优化', {timeout:45000}, async t=>{
  const app=await fixture({respond:e=>{
    if (e.n<=6) return e.n%2 ? toolAction(e,'exec_command',{cmd:'node --test sample.test.js',login:false})
      : replyText(e,'已检查 '+e.n+'\n【目标继续】')
    if (e.n===7) return replyText(e,'请核对新的小屏边界。\n【建议继续】')
    return replyText(e,'已核实。\n【目标完成】')
  }})
  t.after(()=>app.close())
  const root=join(app.home,'workspace')
  await mkdir(root)
  await writeFile(join(root,'sample.test.js'),'console.log("private-output")')
  const {api,post}=await client(app)
  const profile='demo',id=randomUUID()
  const projectId=(await api('project',{path:root})).project.id
  const fullRoute=(await api('defaults',{profile,projectId})).connection.route
  const response=await post('ask',{id,profile,projectId,mode:'full',fullRoute,model:'',effort:'',revision:0,route:'',
    prompt:'持续改进界面',goalPersistent:true,goalLimit:3})
  const events=await Array.fromAsync(readEvents(response.body))
  assert.equal(events.at(-1).type,'done')
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.goalStep),['continue','continue','suggestion'])
  assert.match(app.requests[6].text,/相同工作区、相同验证结果/)
  assert.doesNotMatch(app.requests[6].text,/private-output/)
  assert.match(app.requests[7].text,/新的小屏边界/)
  assert.equal(events.at(-1).stats.goal.used,3)
  assert.equal(events.at(-1).stats.goal.state,'complete')
})
