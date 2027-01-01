import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, client, replyText } from './fixture.js'
import { readEvents } from '../public/api.js'
import { validateImages } from '../src/validation.js'
import { checkImageModel } from '../src/models.js'
import { summaryPrompt } from '../src/summary.js'

const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('图片只允许限量内联 PNG 和 JPEG，拒绝外链、路径以及伪造的消息项',()=>{
  validateImages([png])
  for (const value of [[],null,png,[null],Array(5).fill(png),['https://example.org/image.png'],
    ['/tmp/file'],[png.slice(0,-8)],[png.replace('png','jpeg')],[{type:'localImage',path:'file'}],
    ['data:image/svg+xml;base64,PHN2Zz4='],[png+'A'.repeat(3*1024*1024)]]) {
    assert.throws(()=>validateImages(value),/图片/)
  }
})

test('模型明确只接受文字时阻止带图发送，自定义模型未声明时允许尝试',async()=>{
  const rpc={call:async()=>({data:[
    {model:'text',inputModalities:['text']},
    {model:'vision',inputModalities:['text','image']}
  ]})}
  await assert.rejects(checkImageModel(rpc,'local','text'),/不支持图片/)
  await checkImageModel(rpc,'local','vision')
  await checkImageModel(rpc,'local','custom')
})

test('@ 文件搜索限定已确认的多个项目，仅返回普通文件相对路径，重验失效目录和链接',async t=>{
  const app = await fixture()
  t.after(()=>app.close())
  const {api,post} = await client(app)
  const roots=['主目录','附加目录'].map(name=>join(app.home,name))
  for (const root of roots) {
    for (const dir of ['src','.hidden','node_modules','dist']) {
      await mkdir(join(root,dir),{recursive:true})
      await writeFile(join(root,dir,'示例 demo.js'),'contents must never appear')
    }
    for (const name of ['.env','auth.json','secrets.json','id_dsa','private.key','tokens.txt','foo.PEM']) {
      await writeFile(join(root,name),'secret')
    }
    await link(join(root,'auth.json'),join(root,'hardlink'))
    await symlink(join(root,'src'),join(root,'alias'))
    await symlink(join(root,'src','示例 demo.js'),join(root,'linked'))
  }
  const {project:preview}=await api('project',{path:roots[0],preview:true})
  assert.equal((await post('projectFiles',{projectId:preview.id,query:''})).status,409)
  const {dirs}=await api('workspace',{action:'use',paths:roots})
  const body={projectId:dirs[0].id,additionalProjectIds:[dirs[1].id],query:''}
  const expected=[{index:0,path:'src/示例 demo.js'},{index:1,path:'src/示例 demo.js'}]
  for (const query of ['','示例','DEMO.JS','src/示例']) {
    assert.deepEqual((await api('projectFiles',{...body,query})).items,expected)
  }
  assert.deepEqual((await api('projectFiles',{...body,query:'../'})).items,[])
  assert.equal((await post('projectFiles',{...body,path:app.home})).status,400)
  await rename(join(roots[0],'src'),join(roots[0],'old'))
  await symlink(join(roots[0],'old'),join(roots[0],'src'))
  assert.deepEqual((await api('projectFiles',body)).items,[expected[1]])
  await rename(roots[1],roots[1]+' moved')
  await mkdir(roots[1])
  await writeFile(join(roots[1],'new.js'),'new')
  assert.deepEqual((await api('projectFiles',body)).items,[{index:1,path:'new.js'}])
  await rename(roots[1],roots[1]+' removed')
  assert.equal((await post('projectFiles',body)).status,409)
})

const pictures = payload=>payload.input.filter(i=>i.role==='user').flatMap(i=>i.content)
  .filter(p=>p.type==='input_image').map(p=>p.image_url)

for (const mode of ['chat','workspace']) test(mode+' 图片送达 CLI，原会话可重开预览，交接摘要不发送图片',async t=>{
  const sent=[]
  const app=await fixture({respond:e=>{sent.push(pictures(e.payload))}})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={profile:'demo',id:randomUUID()}
  const body={...key,mode,route:'',revision:0,prompt:'请看图片',model:'',effort:'',images:[png]}
  if (mode==='workspace') {
    await mkdir(join(app.home,'repo'))
    body.projectId=(await api('workspace',{action:'save',paths:['~/repo'],version:''})).dirs[0].id
  }
  const events=await Array.fromAsync(readEvents((await post('ask',body)).body))
  assert.equal(events.at(-1).type,'done',JSON.stringify(events))
  assert.deepEqual(sent[0],[png])
  assert.ok(!JSON.stringify(events).includes('base64'))
  await app.restart()
  const fresh=await client(app)
  const chat=await fresh.api('openChat',key)
  assert.deepEqual(chat.messages[0].images,[png])
  assert.equal(chat.messages[0].text,body.prompt)
  assert.ok(!summaryPrompt(chat.messages).includes('base64'))
  assert.ok(!JSON.stringify(await fresh.api('previewChat',key)).includes('base64'))
  const again=await fresh.post('ask',{...body,mode:'chat',images:undefined,prompt:'继续看',revision:chat.revision,route:chat.route})
  const result=await Array.fromAsync(readEvents(again.body))
  assert.equal(result.at(-1).type,'done',JSON.stringify(result))
  assert.deepEqual(sent[1],[png])
  const handoff=await fresh.post('ask',{...body,images:undefined,prompt:'请交接',revision:result.at(-1).revision,route:chat.route,handoff:true})
  const turns=await Array.fromAsync(readEvents(handoff.body))
  assert.equal(turns.at(-1).type,'done',JSON.stringify(turns))
  assert.deepEqual(sent[2],[])
})

test('带图片的目标自动续做时不重复附加原图',async t=>{
  const sent=[]
  const app=await fixture({respond:e=>{
    sent.push(pictures(e.payload))
    return replyText(e,e.n===1?'在处理\n【目标继续】':'完成\n【目标完成】')
  }})
  t.after(()=>app.close())
  const {post}=await client(app)
  const res=await post('ask',{id:randomUUID(),profile:'demo',mode:'ask',route:'',revision:0,
    model:'',effort:'',prompt:'检查图片',images:[png],goalLimit:2})
  const events=await Array.fromAsync(readEvents(res.body))
  assert.equal(events.at(-1).type,'done',JSON.stringify(events))
  assert.deepEqual(sent,[[png],[png]])
})

test('排队图片只附加到对应消息，重新订阅能恢复当前图片和队列',async t=>{
  const sent=[]
  const app=await fixture({respond:e=>{sent.push(pictures(e.payload))}})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={id:randomUUID(),profile:'demo',runId:randomUUID()}
  const res=await post('ask',{...key,mode:'chat',route:'',revision:0,model:'',effort:'',prompt:'停止测试',images:[png]})
  for await(const e of readEvents(res.body)) if(e.type==='delta') break
  await api('control',{...key,action:'queue',text:'第二张',images:[png]})
  await api('control',{...key,action:'queue',text:'文字'})
  const events=await Array.fromAsync(readEvents((await post('watch',key)).body))
  assert.equal(events.at(-1).type,'done')
  assert.deepEqual(events[0].images,[png])
  assert.deepEqual(events[0].queue[0].images,[png])
  assert.deepEqual(events.filter(e=>e.type==='next').map(e=>e.images),[[png],undefined])
  assert.deepEqual(sent,[[png],[png,png],[png,png]])
})

test('即时补充可发送图片，拒绝把图片作为授权信息，持久化后可重开',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={id:randomUUID(),profile:'demo'}
  const job={...key,runId:randomUUID()}
  const res=await post('ask',{...job,mode:'ask',route:'',revision:0,model:'',effort:'',prompt:'停止测试'})
  let sent=false, accepted=false
  for await (const event of readEvents(res.body)) {
    if (event.type==='delta' && !sent) {
      sent=true
      assert.equal((await post('control',{...job,action:'answer',images:[png]})).status,400)
      await api('control',{...job,action:'steer',text:'追加图片',images:[png]})
    }
    if (event.type==='steered') {
      assert.deepEqual(event.images,[png])
      accepted=true
    }
  }
  assert.equal(accepted,true)
  const {messages}=await api('openChat',key)
  assert.deepEqual(messages.filter(m=>m.role==='user'),[
    {role:'user',text:'停止测试'},
    {role:'user',text:'追加图片',images:[png],steer:true}
  ])
})

test('仅聊天的多次即时补充在重连和重启后各保留一条，续聊时图片和文字只导入一次',async t=>{
  const sent=[]
  const app=await fixture({respond:e=>{sent.push(pictures(e.payload))}})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={id:randomUUID(),profile:'demo'}
  const job={...key,runId:randomUUID()}
  const body={...key,mode:'chat',route:'',revision:0,model:'',effort:'',prompt:'原问题\n停止测试'}
  const stream=await post('ask',{...body,...job})
  for await(const e of readEvents(stream.body)) if(e.type==='delta') break
  const inputs=[{text:'补充一\n换行',images:[png]},{text:'补充二'}]
  for (const input of inputs) await api('control',{...job,action:'steer',...input})
  const events=await Array.fromAsync(readEvents((await post('watch',job)).body))
  const snapshot=events[0]
  assert.equal(snapshot.type,'snapshot')
  assert.equal(snapshot.images,undefined)
  assert.deepEqual(snapshot.steers.map(({offset,...input})=>input),inputs)
  assert.ok(snapshot.steers[0].offset>0)
  assert.equal(events.at(-1).revision,1)
  await app.restart()
  const fresh=await client(app)
  const {messages,revision,route}=await fresh.api('openChat',key)
  assert.deepEqual(messages.filter(m=>m.role==='user'),[
    {role:'user',text:body.prompt},...inputs.map(input=>({role:'user',steer:true,...input}))
  ])
  assert.equal(messages[1].interim,true)
  assert.equal(messages.at(-1).role,'assistant')
  const next=await fresh.post('ask',{...body,revision,route,prompt:'继续'})
  assert.equal((await Array.fromAsync(readEvents(next.body))).at(-1).type,'done')
  assert.deepEqual(app.requests.at(-1).text.match(/原问题|补充一|补充二|继续/g),['原问题','补充一','补充二','继续'])
  assert.deepEqual(sent.at(-1),[png])
})

test('停止后带图队列原样退回，不能在其他会话的任务列表中取得图片',async t=>{
  const app=await fixture()
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={id:randomUUID(),profile:'demo',runId:randomUUID()}
  const res=await post('ask',{...key,mode:'chat',route:'',revision:0,model:'',effort:'',prompt:'停止测试'})
  let done
  for await (const event of readEvents(res.body)) {
    if (event.type==='started') {
      await api('control',{...key,action:'queue',text:'待发送',images:[png]})
      assert.doesNotMatch(JSON.stringify(await api('running',{profile:'demo'})),/base64/)
      assert.deepEqual(await api('running',{profile:'ocean'}),[])
      await api('control',{...key,action:'stop'})
    }
    done=event
  }
  assert.deepEqual(done.unsent,['待发送'])
  assert.deepEqual(done.unsentImages,[png])
})

test('单线程按游标加载更早轮次，保留首轮图片，后续追加消息不改变历史边界',async t=>{
  const app=await fixture({respond:e=>replyText(e,'结果 '+e.n)})
  t.after(()=>app.close())
  const {api,post}=await client(app)
  const key={profile:'demo',id:randomUUID()}
  const {policy,version}=await api('policy',{profile:key.profile})
  await api('policy',{profile:key.profile,policy:{...policy,keepAlive:30},version})
  const body={...key,mode:'ask',route:'',revision:0,model:'',effort:''}
  async function add(n) {
    const res=await post('ask',{...body,prompt:'问题 '+n,images:n===1?[png]:undefined})
    const events=await Array.fromAsync(readEvents(res.body))
    assert.equal(events.at(-1).type,'done')
    body.revision=events.at(-1).revision
    body.route=events.find(e=>e.type==='ready').route
  }
  for(let i=1;i<=12;i++) await add(i)
  const recent=await api('openChat',{...key,recent:1})
  assert.equal(recent.messages.length,20)
  assert.equal(recent.messages[0].text,'问题 3')
  assert.ok(recent.historyCursor.turns)
  await add(13)
  const page=await api('earlier',{...key,cursor:recent.historyCursor,recent:1})
  assert.deepEqual(page.messages.map(m=>m.text),['问题 1','结果 1','问题 2','结果 2'])
  assert.deepEqual(page.messages[0].images,[png])
  assert.equal(page.moreHistory,false)
})
