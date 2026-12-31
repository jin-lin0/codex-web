import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, readFile, stat, writeFile, symlink, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, client, toolAction } from './fixture.js'
import { readEvents } from '../public/api.js'
import { FileChanges } from '../src/changes.js'
import { projectActivity } from '../src/activity.js'
import { Details } from '../src/details.js'

test('访达只定位本地普通文件和目录，处理相对路径、中文、空格、行号和 file 链接',async t=>{
  const opened=[]
  const app=await fixture({openFinder:path=>opened.push(path)})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const home=await realpath(app.home)
  const folder=join(home,'测试项目'), file=join(folder,'演示 (1).js')
  await mkdir(folder)
  await writeFile(file,'content')
  await writeFile(join(folder,'.env.local'),'secret')
  await symlink(file,join(folder,'alias'))
  const projectId=(await api('project',{path:folder})).project.id
  for (const path of ['演示 (1).js:18:3',file+'#L12-L14','file://'+encodeURI(file),'~/测试项目/演示 (1).js','./演示%20(1).js',folder]) {
    assert.deepEqual(await api('reveal',{path,projectId}),{ok:true})
  }
  assert.deepEqual(opened,[file,file,file,file,file,folder])
  for (const path of ['.env.local','alias','file://server/share','//server/path','javascript:alert(1)','https://example.com','%2e%2e/test','/etc/passwd','absent.js','foo\0bar']) {
    assert.equal((await post('reveal',{path,projectId})).status,400,path)
  }
  assert.equal(opened.length,6)
})

test('补丁显示普通文件名不依赖挂载或权限模式，敏感路径与项目外正文仍受保护',()=>{
  const home='/Users/example',path=home+'/workspace'
  const key={id:randomUUID(),profile:'demo'}
  const store=new Details()
  const paths=['main.js',home+'/Documents/说明.md','/opt/demo/other.js',home+'/.ssh/config',
    'tokens.json','id.p8','nested/.env.local','../outside.js','long/'.repeat(55)+'end.js']
  const changes=paths.map((path,i)=>({path,kind:{type:'add'},diff:'example-'+i}))
  changes.push({path:'before.js',kind:{type:'update',move_path:home+'/Documents/after.js'},diff:'moved'})
  changes.push({path:'hidden-move.js',kind:{type:'update',movePath:home+'/.aws/config'},diff:'private'})
  for (const mode of ['workspace','ask','enhanced','full']) {
    const project={home,path,paths:mode==='workspace'?[path]:[],mode}
    let step
    const observe=projectActivity(project,e=>{step=e.step},store.capture(key.profile,key.id))
    observe('item/completed',{item:{id:'edit',type:'fileChange',status:'completed',changes}})
    assert.deepEqual(step.files.map(f=>f.path || f.kind),['main.js','~/Documents/说明.md','/opt/demo/other.js',
      'hidden','hidden','hidden','hidden','hidden',paths[8],'before.js','hidden'])
    assert.equal(step.files[9].to,'~/Documents/after.js')
    assert.doesNotMatch(JSON.stringify(step),/example|\.env|\.ssh|\.aws|tokens|\.p8/)
    if (step.detailId) {
      const detail=store.read({...key,detailId:step.detailId})
      assert.doesNotMatch(detail.patch,/example-[1-7]|private|moved|tokens/)
    }
  }
})

test('超过 12 个文件时可按需查看所有普通路径，不把正文或敏感文件名放进列表',()=>{
  const key={id:randomUUID(),profile:'demo'},store=new Details()
  const scope={home:'/Users/example',paths:[],path:'/tmp/task',mode:'full'}
  const changes=Array.from({length:16},(_,i)=>({
    path:scope.home+'/Documents/'+i+'.txt',kind:{type:'add'},diff:'outside-content'
  }))
  changes[12].path=scope.home+'/.env.local'
  changes[13].kind={type:'update',movePath:scope.home+'/Documents/移动.txt'}
  let step
  const observe=projectActivity(scope,e=>{step=e.step},store.capture(key.profile,key.id))
  observe('item/completed',{item:{type:'fileChange',id:'patch',status:'completed',changes}})
  assert.equal(step.files.length,12)
  assert.equal(step.hasFileList,true)
  assert.doesNotMatch(JSON.stringify(step),/15\.txt/)
  const detail=store.read({...key,detailId:step.detailId})
  assert.equal(detail.paths.split('\n').length,16)
  assert.match(detail.paths,/13\.txt → ~\/Documents\/移动.txt/)
  assert.match(detail.paths,/15\.txt/)
  assert.doesNotMatch(JSON.stringify(detail),/outside-content|\.env|example/)
})

test('主目录、附加目录与项目外的补丁在执行时和重启后显示相同路径',async t=>{
  let command
  const app=await fixture({respond:e=>e.n===1 && toolAction(e,'exec_command',{cmd:command,login:false})})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const home=await realpath(app.home)
  const primary=join(home,'primary'),extra=join(home,'extra'),outside=join(home,'other')
  for (const dir of [primary,extra,outside]) await mkdir(dir)
  const {dirs}=await api('workspace',{action:'save',paths:[primary,extra],version:''})
  const key={id:randomUUID(),profile:'demo'}
  const projectId=dirs[0].id
  const fullRoute=(await api('defaults',{profile:key.profile,projectId})).connection.route
  command=["apply_patch <<'PATCH'",'*** Begin Patch',
    ...[primary,extra,outside].flatMap(dir=>['*** Add File: '+join(dir,'示例.txt'),'+fixture-text']),
    '*** End Patch','PATCH'].join('\n')
  const res=await post('ask',{...key,mode:'full',projectId,additionalProjectIds:[dirs[1].id],
    fullRoute,model:'',effort:'',revision:0,route:'',prompt:'补丁路径'})
  const events=await Array.fromAsync(readEvents(res.body))
  assert.equal(events.at(-1).type,'done')
  const paths=files=>files.map(f=>f.path).sort()
  const expected=['[1] primary/示例.txt','[2] extra/示例.txt','~/other/示例.txt'].sort()
  const steps=events.filter(e=>e.step?.kind==='patch').map(e=>e.step)
  assert.ok(steps.length)
  for (const step of steps) assert.deepEqual(paths(step.files),expected)
  assert.deepEqual(paths(events.findLast(e=>e.type==='changes').changes.files),expected)
  assert.doesNotMatch(JSON.stringify(steps),/desk-fixture|fixture-text/)
  await app.restart()
  const fresh=await client(app)
  const {messages}=await fresh.api('openChat',key)
  const step=messages.at(-1).steps.find(s=>s.kind==='patch')
  assert.deepEqual(paths(step.files),expected)
  const detail=await fresh.api('detail',{...key,detailId:step.detailId})
  assert.match(detail.patch,/\[2\] extra\/示例.txt/)
  assert.doesNotMatch(detail.patch,/other\/|desk-fixture/)
})

test('文件变更完整记录成功补丁，隐藏敏感路径并排除审批拒绝和失败的补丁',async()=>{
  let result
  const audit=new FileChanges({path:'/work',paths:['/work'],home:'/home',mode:'workspace'},e=>result=e.changes)
  const changes=Array.from({length:16},(_,i)=>({path:'src/file'+i,kind:{type:'add'},diff:'secret-content'}))
  const item={type:'fileChange',changes:[...changes,{path:'.env',kind:{type:'update'}}]}
  for (const status of ['declined','failed']) audit.observe('item/completed',{...item,status})
  assert.equal(result,undefined)
  audit.observe('item/completed',{...item,status:'completed'})
  await audit.finish()
  assert.equal(result.files.length,16)
  assert.ok(result.hidden)
  assert.doesNotMatch(JSON.stringify(result),/\.env|secret-content/)
})

test('目录对比能发现脚本间接写入，目录被替换时不会把整棵树报成删除',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {api}=await client(app)
  const home=await realpath(app.home), path=join(home,'source')
  await mkdir(path)
  await writeFile(join(path,'previous'),'content')
  await writeFile(join(path,'removed'),'content')
  const {project}=await api('project',{path})
  const scope={mode:'full',home,path,paths:[path],ids:[project.id]}
  let result
  const tracker=new FileChanges(scope,e=>result=e.changes)
  await tracker.start()
  await writeFile(join(path,'previous'),'edit')
  await writeFile(join(path,'created'),'content')
  await unlink(join(path,'removed'))
  await tracker.finish()
  assert.deepEqual(result.files.map(f=>f.kind).sort(),['add','delete','update'])
  assert.ok(result.files.every(f=>f.source==='directory'))
  const replaced=new FileChanges(scope,e=>result=e.changes)
  await replaced.start()
  await rename(path,path+'-old')
  await mkdir(path)
  await replaced.finish()
  assert.equal(result.partial,true)
  assert.deepEqual(result.files,[])
})

test('自动对比跳过各层构建目录，保留同名文件、相似路径和明确的 CLI 补丁',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {api}=await client(app)
  const home=await realpath(app.home),path=join(home,'demo')
  for (const dir of ['dist','packages/app/BUILD','coverage','src','dist-tools']) {
    await mkdir(join(path,dir),{recursive:true})
  }
  await writeFile(join(path,'dist/old.js'),'old')
  const {project}=await api('project',{path})
  const reports=[]
  const tracker=new FileChanges({mode:'full',home,path,paths:[path],ids:[project.id]},e=>reports.push(e.changes))
  await tracker.start()
  const item={id:'build',type:'commandExecution',command:'tool dist/new.js packages/app/BUILD/app.js coverage/report.xml src/build'}
  tracker.observe('item/started',item)
  await unlink(join(path,'dist/old.js'))
  for (const file of ['dist/new.js','packages/app/BUILD/app.js','coverage/report.xml','src/build','dist-tools/config.js']) {
    await writeFile(join(path,file),'output')
  }
  tracker.observe('item/completed',item)
  tracker.observe('item/completed',{type:'fileChange',status:'completed',changes:[{kind:{type:'add'},path:'dist/manual.js'}]})
  await tracker.finish()
  assert.deepEqual(reports.at(-1).files.map(f=>f.source+' '+f.path).sort(),
    ['command src/build','directory dist-tools/config.js','patch dist/manual.js'])
  assert.equal(reports.at(-1).partial,false)
  assert.doesNotMatch(JSON.stringify(reports),/old\.js|new\.js|app\.js|report\.xml/)
})

test('无沙箱的命令改动按对话和轮次保存，跨交接、重开和重启，删除会清理记录',async t=>{
  const commands=[]
  const app=await fixture({respond:e=>{
    if (commands.length) return toolAction(e,'exec_command',{cmd:commands.shift(),login:false})
  }})
  t.after(()=>app.close())
  const home=await realpath(app.home)
  const root=join(home,'demo'),other=join(home,'extra')
  await mkdir(root)
  await mkdir(other)
  await writeFile(join(root,'old.txt'),'old')
  await writeFile(join(root,'remove.txt'),'remove')
  await writeFile(join(root,'manual.txt'),'unchanged')
  await writeFile(join(root,'rename.txt'),'moved')
  const {api,post}=await client(app)
  const {dirs}=await api('workspace',{action:'save',paths:[root,other],version:''})
  const key={id:randomUUID(),profile:'demo'}
  const projectId=dirs[0].id
  const fullRoute=(await api('defaults',{profile:key.profile,projectId})).connection.route
  const body={...key,projectId,additionalProjectIds:[dirs[1].id],mode:'full',fullRoute,model:'',effort:'',revision:0,route:'',prompt:'操作文件'}
  async function send(params) {
    const res=await post('ask',params)
    const events=await Array.fromAsync(readEvents(res.body))
    assert.equal(events.at(-1).type,'done',JSON.stringify(events))
    params.route=events.find(e=>e.type==='ready').route
    params.revision=events.at(-1).revision
    return events.filter(e=>e.type==='changes').at(-1)?.changes
  }
  commands.push('echo one > new.txt; echo two >> old.txt; mv rename.txt moved.txt; rm remove.txt; echo secret > .env; echo new > "'+other+'/other.txt"')
  const report=await send(body)
  const files=report.files.map(f=>f.kind+' '+f.path).sort()
  assert.deepEqual(files,['add [1] demo/new.txt','add [2] extra/other.txt','delete [1] demo/remove.txt','move [1] demo/rename.txt','update [1] demo/old.txt'].sort(),JSON.stringify(report))
  assert.doesNotMatch(JSON.stringify(report),/secret|\.env|manual|desk-fixture/)
  commands.push('rm new.txt; mkdir -p "'+other+'/dist"; echo output > "'+other+'/dist/app.js"')
  body.handoff=true
  assert.equal((await send(body)).files[0].kind,'delete')
  const log=join(home,'.codex-demo','web-changes',key.id+'.json')
  assert.equal((await stat(log)).mode&0o777,0o600)
  assert.doesNotMatch(await readFile(log,'utf8'),/secret|\.env|echo|manual|dist\/app\.js/)
  await app.restart()
  const fresh=await client(app)
  const chat=await fresh.api('openChat',key)
  assert.deepEqual(chat.messages[1].changes,report)
  assert.equal(chat.messages[3].changes.files[0].kind,'delete')
  await fresh.api('deleteChat',{...key,native:true})
  await assert.rejects(stat(log),{code:'ENOENT'})
})

test('无项目的无沙箱对话可记录命令中明确指定的主目录文件',async t=>{
  let command
  const app=await fixture({respond:e=>{
    if (e.n===1) return toolAction(e,'exec_command',{cmd:command,login:false})
  }})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const home=await realpath(app.home)
  command='echo data > "'+home+'/outside name.txt"'
  const profile='demo', settings=await api('settings',{profile})
  const fullRoute=settings.providers.find(p=>p.id===settings.provider).route
  const res=await post('ask',{id:randomUUID(),profile,mode:'full',fullRoute,model:'',effort:'',revision:0,route:'',prompt:'写入测试文件'})
  const events=await Array.fromAsync(readEvents(res.body))
  const report=events.filter(e=>e.type==='changes').at(-1)?.changes
  assert.equal(report?.files[0]?.path,'~/outside name.txt',JSON.stringify(events))
  assert.equal(report.files[0].kind,'add')
})

test('开始事件到达较晚时仍能识别显式重定向的新文件，不把输入当成输出',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const home=await realpath(app.home)
  let result
  const tracker=new FileChanges({mode:'full',home,path:home,paths:[]},e=>result=e.changes)
  await tracker.start()
  await writeFile(join(home,'input.txt'),'x')
  await writeFile(join(home,'output file.txt'),'x')
  await new Promise(resolve=>setTimeout(resolve,35))
  const item={id:'output',type:'commandExecution',command:'cat input.txt > "output file.txt"'}
  tracker.observe('item/started',item)
  tracker.observe('item/completed',item)
  await tracker.finish()
  assert.deepEqual(result.files.map(f=>f.path),['~/output file.txt'])
})
