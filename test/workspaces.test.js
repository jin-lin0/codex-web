import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {mkdir, realpath, rename, stat, symlink, writeFile} from 'node:fs/promises'
import {fixture, client} from './fixture.js'
import {readEvents} from '../public/api.js'

async function setup(t) {
  const app=await fixture()
  t.after(()=>app.close())
  const home=await realpath(app.home)
  const paths=['前端 UI','server','other'].map(d=>join(home,d))
  await Promise.all(paths.map(path=>mkdir(path)))
  return {app,home,paths,...await client(app)}
}

function question(dirs) {
  return {profile:'demo',id:randomUUID(),prompt:'project test',model:'',effort:'',revision:0,route:'',
    projectId:dirs[0].id,additionalProjectIds:dirs.slice(1).map(d=>d.id)}
}

async function ask(post,body) {
  const events=await Array.fromAsync(readEvents((await post('ask',body)).body))
  const ready=events.find(e=>e.type==='ready')
  assert.equal(events.at(-1).type,'done',JSON.stringify(events.at(-1)))
  body.revision=events.at(-1).revision
  body.route=ready.route
  return ready
}

test('超过十六个工作目录仍能保存、重启、引用文件并交给工具线程',async t=>{
  const {app,home,api}=await setup(t)
  const paths=Array.from({length:18},(_,n)=>join(home,'workspace-'+n))
  await Promise.all(paths.map(path=>mkdir(path)))
  await writeFile(join(paths.at(-1),'final.txt'),'fixture')
  const saved=await api('workspace',{action:'save',version:'',paths})
  await app.restart()
  const next=await client(app)
  assert.deepEqual((await next.api('projects')).workspaces[0].dirs,saved.dirs)
  const body=question(saved.dirs)
  const {projectId,additionalProjectIds}=body
  const files=await next.api('projectFiles',{projectId,additionalProjectIds,query:'final.txt'})
  assert.deepEqual(files.items,[{index:17,path:'final.txt'}])
  const ready=await ask(next.post,body)
  assert.equal(ready.project.extra.length,17)
})

test('保存的多目录项目跨重启恢复，已有对话沿用线程，项目内新对话相互独立',async t=>{
  const {app,home,paths,api,post}=await setup(t)
  const {version}=await api('projects')
  const saved=await api('workspace',{action:'save',name:'我的项目',version,paths:paths.slice(0,2)})
  assert.equal(saved.workspaces.length,1)
  assert.equal((await stat(join(home,'.config','codex-web','projects.json'))).mode & 0o777,0o600)
  const body=question(saved.dirs)
  await ask(post,body)
  await app.restart()
  const next=await client(app)
  const ready=await ask(next.post,body)
  assert.equal(ready.restored,'native')
  assert.equal(ready.project.extra[0].id,saved.dirs[1].id)
  const restored=await next.api('projects')
  assert.equal(restored.workspaces[0].missing,false)
  assert.deepEqual(restored.workspaces[0].dirs,saved.dirs)
  const other=question(saved.dirs)
  other.prompt='independent request'
  assert.equal((await ask(next.post,other)).resumed,false)
  assert.doesNotMatch(app.requests.at(-1).text,/project test/)
  const listing=await next.api('listChats',{profile:'demo'})
  assert.equal(listing.items.length,2)
  assert.ok(listing.items.every(item=>item.project.id===saved.dirs[0].id && item.project.extra[0].id===saved.dirs[1].id))
  assert.deepEqual((await next.api('listChats',{profile:'ocean'})).items,[])
})

test('编辑和移除保存项目不会修改旧会话的工作区或删除文件，过期请求不能覆盖项目',async t=>{
  const {app,paths,api,post}=await setup(t)
  const first=await api('workspace',{action:'save',version:'',paths:paths.slice(0,2)})
  const body=question(first.dirs)
  await ask(post,body)
  const revised=await api('workspace',{action:'save',key:first.key,version:first.version,name:'重命名',paths:[paths[0],paths[2]]})
  assert.equal(revised.key,first.key)
  assert.equal(revised.workspaces[0].name,'重命名')
  assert.equal((await post('workspace',{action:'remove',key:first.key,version:first.version})).status,409)
  const latest=await api('openChat',{profile:'demo',id:body.id})
  assert.equal(latest.project.extra[0].id,first.dirs[1].id)
  await api('workspace',{action:'remove',key:first.key,version:revised.version})
  await app.restart()
  const next=await client(app)
  assert.deepEqual((await next.api('projects')).workspaces,[])
  assert.equal((await next.api('openChat',{profile:'demo',id:body.id})).messages.length,2)
  assert.ok((await stat(paths[0])).isDirectory())
  assert.equal((await next.post('ask',body)).status,409)
})

test('原路径重建后，主目录和附加目录沿用原标识、侧栏项目和对话',async t=>{
  const {app,paths,api,post}=await setup(t)
  const roots=paths.slice(0,2)
  const saved=await api('workspace',{action:'save',version:'',paths:roots})
  const body=question(saved.dirs)
  await ask(post,body)
  const {route}=body
  for (const path of roots) {
    await rename(path,path+'-old')
    await mkdir(path)
  }
  const again=await api('workspace',{action:'save',version:saved.version,paths:roots})
  assert.equal(again.key,saved.key)
  assert.equal(again.workspaces.length,1)
  assert.deepEqual(again.dirs,saved.dirs)
  await app.restart()
  const next=await client(app)
  assert.equal((await next.api('projects')).workspaces[0].missing,false)
  const opened=await next.api('openChat',{id:body.id,profile:body.profile})
  assert.equal(opened.project.id,body.projectId)
  assert.deepEqual(opened.project.extra.map(p=>p.id),body.additionalProjectIds)
  assert.equal((await ask(next.post,body)).restored,'native')
  assert.equal(body.route,route)
})

test('缺失、符号链接、越界或重复的目录不会自动获得旧会话授权',async t=>{
  const {app,paths,api,post}=await setup(t)
  const [one,two]=paths
  for(const invalid of [[one,one],[one,'/'],[one,join(app.home,'.codex-demo')],[one,'~/missing']]){
    assert.equal((await post('workspace',{action:'save',paths:invalid,version:''})).status,400)
  }
  assert.equal((await api('projects')).projects.length,0)
  const saved=await api('workspace',{action:'save',paths:[one,two],version:''})
  const body=question(saved.dirs)
  await rename(two,two+'-old')
  await app.restart()
  const next=await client(app)
  const info=await next.api('projects')
  assert.equal(info.workspaces[0].missing,true)
  assert.ok(!info.projects.some(p=>p.id===saved.dirs[1].id))
  assert.equal((await next.post('ask',body)).status,409)
  await symlink(two+'-old',two)
  assert.equal((await next.api('projects')).workspaces[0].missing,true)
  assert.equal((await next.post('ask',body)).status,409)
  assert.equal(app.requests.length,0)
})

test('浏览、取消和临时使用不持久化，完全相同的目录组合不会重复保存',async t=>{
  const {paths,app,api}=await setup(t)
  await api('project',{preview:true,path:paths[0]})
  assert.deepEqual((await api('projects')).projects,[])
  await api('workspace',{action:'use',paths})
  await app.restart()
  const c=await client(app)
  assert.deepEqual((await c.api('projects')).projects,[])
  const saved=await c.api('workspace',{action:'save',name:'demo',paths,version:''})
  const again=await c.api('workspace',{action:'save',paths,version:saved.version})
  assert.equal(again.key,saved.key)
  assert.equal(again.workspaces.length,1)
  assert.equal(again.workspaces[0].name,'demo')
})

test('共享链接不能充当本机项目授权文件',async t=>{
  const {home,post}=await setup(t)
  const dir=join(home,'.config','codex-web')
  await mkdir(dir,{recursive:true})
  await writeFile(join(home,'external.json'),'{}')
  await symlink(join(home,'external.json'),join(dir,'projects.json'))
  assert.ok(!(await post('projects')).ok)
})

test('旧会话可以预填实际主目录，查看提示不会授权，确认一次后重启可直接续聊',async t=>{
  const {app,api,post,paths}=await setup(t)
  const {project}=await api('project',{path:paths[0]})
  const body=question([project])
  await ask(post,body)
  await app.restart()
  const next=await client(app)
  const opened=await next.api('openChat',{profile:body.profile,id:body.id})
  assert.equal(opened.suggestRoot,true)
  const hint=await next.api('project',{preview:true,suggestion:project.id})
  assert.deepEqual(hint.project,project)
  assert.deepEqual((await next.api('projects')).projects,[])
  assert.equal((await next.post('ask',body)).status,409)
  await next.api('workspace',{action:'save',version:'',paths:[hint.project.path]})
  await app.restart()
  const resumed=await client(app)
  assert.equal((await ask(resumed.post,body)).restored,'native')
})
