import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {Jobs} from '../src/jobs.js'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdir,writeFile,symlink,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {fixture,client} from './fixture.js'
import {TaskClock,Throttle} from '../src/tasks.js'
import {contextDue,prepareDue} from '../src/policy.js'

test('项目预览拒绝敏感路径、链接和目录穿越，Git 只允许核对过的快进合并',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {api}=await client(app)
  const cwd=join(await realpath(app.home),'repo')
  await mkdir(cwd)
  const git=(...args)=>promisify(execFile)('git',['-c','user.name=Local','-c','user.email=local@example.test',...args],{cwd})
  await git('init','-q')
  await writeFile(join(cwd,'a.md'),'# Test\npassword=should-not-show')
  await git('add','a.md')
  await git('commit','-qm','initial')
  const {project}=await api('project',{path:cwd})
  const inspect=(action,extra)=>api('inspect',{projectId:project.id,action,...extra})
  const file=path=>inspect('file',{path})
  assert.doesNotMatch((await file('a.md')).text,/should-not-show/)
  await symlink(join(cwd,'a.md'),join(cwd,'link'))
  for (const path of ['link','.env','../config.toml','.git/config']) await assert.rejects(file(path))
  await git('add','link')
  await git('commit','-qm','link')
  const {branch,head}=await inspect('git')
  const {tree,path}=await inspect('createTree',{branch,head})
  const registered=await inspect('tree',{tree})
  assert.equal(registered.path,path)
  const {key}=await api('workspace',{action:'save',version:'',paths:[cwd]})
  const team={profile:'demo',key,signature:project.id}
  const member={...team,action:'save',name:'独立核验',root:registered.id,tree,brief:'检查数据'}
  const lead=await api('team',{...team,action:'save',version:'',name:'统筹',root:'',brief:''})
  const roster=await api('team',{...member,version:lead.version})
  assert.equal(roster.members[1].treePath,path)
  await assert.rejects(api('team',{...member,name:'重复使用',version:roster.version}),/已分配/)
  await writeFile(join(path,'b.csv'),'a,b\n1,2')
  await git('-C',path,'add','b.csv')
  await git('-C',path,'commit','-qm','data')
  const review=await inspect('reviewTree',{branch,head,tree})
  assert.match(review.text,/b.csv/)
  assert.equal(review.reason,'')
  await assert.rejects(inspect('mergeTree',{branch,head,tree,target:head}))
  await inspect('mergeTree',{branch,head,tree,target:review.target})
  assert.equal((await file('b.csv')).text,'a,b\n1,2')
  await assert.rejects(inspect('mergeTree',{branch,head,tree,target:review.target}))
  await app.restart()
  const restored=await (await client(app)).api('team',{...team,action:'load'})
  assert.equal(restored.members[1].state,'idle')
})

test('任务耗时排除等待误报，限流只降低后续名额，上下文提醒与交接可单独关闭',()=>{
  const clock=new TaskClock(1),job={pending:new Set()}
  clock.observe({type:'started'},job,100)
  assert.ok(clock.view(1,60200).warning)
  clock.observe({type:'activity',phase:'waiting'},job,60100)
  assert.equal(clock.view(1,130000).warning,'')
  assert.equal(clock.view(1,130000).durations.model,60000)
  const throttle=new Throttle(),policy={adaptive:true,teamLimit:10,auto:true,prepare:75,contextWarn:70,contextForce:85}
  throttle.feedback('demo',policy,20,'rateLimit')
  assert.equal(throttle.limit('demo',policy,20),5)
  assert.equal(throttle.limit('demo',{...policy,adaptive:false},20),10)
  assert.ok(prepareDue(policy,{calls:3,context:70}))
  assert.equal(contextDue(policy,{context:84}),false)
  assert.equal(contextDue(policy,{context:85}),true)
  assert.equal(contextDue({...policy,contextForce:0},{context:100}),false)
})

test('团队写入冲突按真实挂载目录匹配，忽略环境扫描和其他工作树',async()=>{
  const pending=Promise.withResolvers()
  const writers=[]
  const jobs=new Jobs({maxTasks:3,async ask(body,signal,emit) {
    writers.push((path,source='patch')=>emit({type:'changes',changes:{files:[{path,source}]}}))
    await pending.promise
    emit({type:'done',stored:true})
  }})
  const a='a'.repeat(64),b='b'.repeat(64)
  const start=(projectId,additionalProjectIds,name)=>jobs.start({
    profile:'demo',id:randomUUID(),mode:'workspace',projectId,additionalProjectIds,
    prompt:'test',model:'',effort:'',route:'',revision:0
  },new AbortController().signal,()=>{},{key:'test',name,host:'demo'})
  const running=[start(a,[b],'统筹'),start(a,[],'甲'),start(b,[],'乙')]
  writers[0]('[2] work/source.js')
  writers[1]('source.js')
  writers[2]('source.js','directory')
  assert.deepEqual(jobs.dashboard().active.map(r=>r.conflicts),[0,0,0])
  writers[2]('source.js','command')
  assert.deepEqual(jobs.dashboard().active.map(r=>r.conflicts),[1,0,1])
  pending.resolve()
  await Promise.all(running)
  assert.equal(jobs.dashboard().recent.filter(r=>r.conflicts).length,2)
})
