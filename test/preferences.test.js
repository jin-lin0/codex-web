import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyChatDefaults, beginTurn, newChat } from '../public/chat.js'
import { pref, saveOptions, applyOptions, saveStartPreferences, startPreferences, backgroundChoice, backgroundColor, validBackground } from '../public/storage.js'

function storage(t) {
  const values=new Map()
  t.mock.method(pref,'get',key=>values.get(key) ?? null)
  t.mock.method(pref,'set',(key,value)=>values.set(key,value))
  return values
}

test('默认跟随项目，不读取无效的权限、目标开关或续做次数',t=>{
  const values=storage(t)
  for (const data of [null,'{',JSON.stringify({mode:['enhanced'],goal:'true',limit:101}),
    JSON.stringify({mode:'constructor',goal:1,limit:1.2,persistent:'true'})]) {
    values.set('new-chat',data)
    assert.deepEqual(startPreferences(),{mode:'auto',goal:false,persistent:false,limit:100})
    assert.equal(beginTurn(newChat(),'问题').request.mode,'chat')
    assert.equal(beginTurn(newChat('demo',{id:'project'}),'问题').request.mode,'workspace')
  }
})

test('持续执行仅随本次工具目标生效，旧设置保持关闭，单次取消不影响默认值',t=>{
  storage(t)
  saveStartPreferences({mode:'ask',goal:true,limit:3})
  assert.equal(beginTurn(newChat('demo'),'普通目标').request.goalPersistent,undefined)
  saveStartPreferences({mode:'ask',goal:true,limit:3,persistent:true})
  const chat=newChat('demo')
  assert.equal(beginTurn(chat,'持续目标').request.goalPersistent,true)
  assert.equal(beginTurn(chat,'普通追问').request.goalPersistent,undefined)
  const once=newChat('demo')
  once.goalPersistent=false
  assert.equal(beginTurn(once,'单次取消').request.goalPersistent,undefined)
  assert.equal(beginTurn(newChat('demo',null,'chat'),'仅聊天').request.goalPersistent,undefined)
  assert.equal(beginTurn(newChat('demo'),'持续目标').request.goalPersistent,true)
})

test('目标只预选新对话首轮，临时调整不改变下一次新建的默认值',t=>{
  storage(t)
  assert.ok(saveStartPreferences({mode:'enhanced',goal:true,limit:50}))
  const chat=newChat('demo')
  assert.equal(chat.mode,'enhanced')
  assert.equal(chat.confirmation,undefined)
  chat.goalLimit=2
  assert.equal(beginTurn(chat,'首次发送').request.goalLimit,2)
  assert.equal(beginTurn(chat,'普通追问').request.goalLimit,undefined)
  const other=newChat('other',{id:'project'})
  assert.equal(other.mode,'enhanced')
  assert.equal(other.goalLimit,50)
  assert.equal(other.confirmation,undefined)
})

test('无沙箱只绑定当前对话的服务商，不复用增强访问的绑定或持久化',t=>{
  const values=storage(t)
  saveStartPreferences({mode:'full',goal:false,limit:12})
  const chat=newChat('demo')
  assert.equal(chat.mode,'full')
  assert.equal(chat.confirmation,undefined)
  chat.confirmation={mode:'enhanced',route:'wrong'}
  assert.equal(beginTurn(chat,'test').request.fullRoute,undefined)
  chat.confirmation={mode:'full',route:'confirmed'}
  const request=beginTurn(chat,'test').request
  assert.equal(request.fullRoute,'confirmed')
  assert.equal(request.enhancedRoute,undefined)
  saveOptions(chat)
  assert.doesNotMatch(values.get('chat-options-demo-'+chat.id),/full|confirmed/)
  assert.equal(applyOptions({id:chat.id,profile:chat.profile}).mode,undefined)
})

test('打开已保存的项目对话时，显式默认模式和目标优先于历史设置，授权不沿用',t=>{
  storage(t)
  const chat=newChat('demo',{id:'project'},'workspace')
  chat.model='demo-model'
  saveOptions(chat)
  saveStartPreferences({mode:'full',goal:true,limit:40})
  const reopened=applyOptions({id:chat.id,profile:chat.profile,project:chat.project,messages:[],confirmation:{mode:'full',route:'old'}})
  assert.equal(reopened.mode,'workspace')
  applyChatDefaults(reopened)
  assert.equal(reopened.confirmation,undefined)
  const {request}=beginTurn(reopened,'继续')
  assert.equal(request.mode,'full')
  assert.equal(request.goalLimit,40)
  assert.equal(request.fullRoute,undefined)
  assert.equal(request.model,'demo-model')
  assert.equal(beginTurn(reopened,'普通追问').request.goalLimit,undefined)
  saveStartPreferences({mode:'auto',goal:false,limit:12})
  assert.equal(applyChatDefaults({mode:'ask'}).mode,'ask')
})

test('浏览器记住的附加目录只对同一主目录生效',t=>{
  storage(t)
  const chat=newChat('demo',{id:'main',extra:[{id:'local'}]})
  saveOptions(chat)
  const reopen=id=>applyOptions({...chat,project:{id,extra:[{id:'server'}]}})
  assert.equal(reopen('main').project.extra[0].id,'local')
  assert.equal(reopen('other').project.extra[0].id,'server')
})

test('仅聊天不会发送目标，跟随项目时只在工作区启用',t=>{
  storage(t)
  const project={id:'project'}
  saveStartPreferences({mode:'chat',goal:true,limit:10})
  const chat=beginTurn(newChat('demo',project),'问答')
  assert.equal(chat.request.mode,'chat')
  assert.equal(chat.request.goalLimit,undefined)
  assert.equal(chat.goal,undefined)
  saveStartPreferences({mode:'auto',goal:true,limit:10})
  assert.equal(beginTurn(newChat('demo'),'问答').request.goalLimit,undefined)
  assert.equal(beginTurn(newChat('demo',project),'开发').request.goalLimit,10)
})

test('背景色仅接受预设或六位色值，明暗模式跟随同一选择，非法偏好回到原色',t=>{
  const values=storage(t)
  for (const invalid of [null,[],{},'constructor','__proto__','url(example.com)','#000000;','#abcd']) {
    values.set('background',invalid)
    assert.equal(validBackground(invalid),false)
    assert.equal(backgroundChoice(),'original')
  }
  values.set('background','sky')
  assert.equal(backgroundChoice(),'sky')
  assert.notEqual(backgroundColor('sky',false),backgroundColor('sky',true))
  assert.equal(backgroundColor('#F9EADB',false),'#f9eadb')
  assert.equal(backgroundColor('#111122',true),'#111122')
  assert.notEqual(backgroundColor('#111122',false),'#111122')
  assert.notEqual(backgroundColor('#ffffff',true),'#ffffff')
})
