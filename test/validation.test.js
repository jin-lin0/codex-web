import { test } from 'node:test'
import assert from 'node:assert/strict'
import { profileName, modelName, endpoint, origin, publicError, settingsChanges,
  turnFailure, validateChat, resumeText, WebError } from '../src/validation.js'
import { recentContext } from '../public/storage.js'

test('配置名称和模型仅允许受支持的格式', () => {
  for (const value of ['default','work-2','abc.xyz','demo_1']) assert.ok(profileName(value))
  for (const value of ['..','./other','/tmp','a b','a;b','--help',123,null]) assert.ok(!profileName(value))
  for (const value of ['example-1.5','relay/model:latest']) assert.ok(modelName(value))
  for (const value of ['--profile','x=y','$(id)','x\ny','sk-example','']) assert.ok(!modelName(value))
})

test('中转站地址仅支持 HTTPS 或本机 HTTP，隐藏路径', () => {
  assert.equal(endpoint('https://EXAMPLE.com/v1/'),'https://example.com/v1')
  assert.equal(origin('https://example.com/a/test/v1'),'https://example.com')
  assert.equal(endpoint('http://localhost:8080/v1'),'http://localhost:8080/v1')
  assert.equal(endpoint('http://127.0.0.1:3020'),'http://127.0.0.1:3020')
  for (const url of ['http://example.com','ftp://example.com','https://a@b.com','https://a/b?x','https://a/#x',
    'https://a/%20','https://a\\evil','https://a/sk-demo','\nhttps://wrong','data:abc','https://',null]) {
    assert.throws(()=>endpoint(url), WebError)
    assert.equal(origin(url),'')
  }
})

test('只允许预定义配置字段和已存在的服务商', () => {
  const providers = [{id:'test'}]
  const edits = settingsChanges({model:'example',effort:'low',verbosity:'high',provider:'test'},providers,true)
  assert.deepEqual(edits.map(edit=>edit.keyPath),['model','model_reasoning_effort','model_verbosity','model_provider'])
  for (const changes of [{}, {effort:'unsupported'}, {provider:'unknown'}, {model:'--test'},
    {filePath:'other'}, {auth:{}}, {model:'abc',features:{}}, {provider:'test'}]) {
    assert.throws(()=>settingsChanges(changes,providers,false), WebError)
  }
})

test('原始 CLI 失败内容不会返回网页', () => {
  const value = 'private-test-detail'
  assert.doesNotMatch(publicError(new Error(value)),/private-test-detail/)
  assert.doesNotMatch(turnFailure({httpConnectionFailed:{httpStatusCode:401,detail:value}}),/private-test-detail/)
  assert.match(turnFailure('modelNotFound'),/模型/)
})

test('恢复上下文只选完整轮次并遵守长度限制', () => {
  const pair = [{role:'user',text:'提问'}, {role:'assistant',text:'回答'}]
  const many = Array.from({length:50},()=>pair).flat()
  assert.equal(recentContext(many).length,80)
  assert.deepEqual(recentContext([...pair,pair[0],{...pair[1],error:'failed'}]),pair)
  assert.deepEqual(recentContext([...pair,pair[0],{...pair[1],stopped:true}]),pair)
  assert.deepEqual(recentContext([pair[0],{...pair[1],text:'a'.repeat(100001)}]),[])
  assert.equal(resumeText([],'原文'),'原文')
  assert.match(resumeText(pair,'新问题'),/回答/)
  const valid = {id:'5ba40aab-0aa2-4379-8dd3-bf124f835f52',profile:'demo',prompt:'你好',history:pair,route:'',revision:0,model:'',effort:''}
  validateChat(valid)
  for (const invalid of [{prompt:''},{prompt:'a'.repeat(64001)},{history:[{role:'developer',text:'test'}]},
    {command:'invalid'},{model:[]},{effort:'unsupported'},{id:'..'}]) {
    assert.throws(()=>validateChat({...valid,...invalid}),WebError)
  }
})
