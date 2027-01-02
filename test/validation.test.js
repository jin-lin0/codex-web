import { test } from 'node:test'
import assert from 'node:assert/strict'
import { relayHandoff } from '../public/rules.js'
import { profileName, modelName, endpoint, origin, publicError, settingsChanges,
  turnError, turnFailure, validateChat, WebError } from '../src/validation.js'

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

test('仅 pirten 按 repair_code 识别单会话上限，次数仅用于显示，未知错误码不能靠文案触发交接',()=>{
  const capped={status:400,type:'error',repair_code:'session_calls_limit',repair_hint:'private-hint',
    error:{type:'invalid_request_error',code:'invalid_request_error',
      message:'GPT 本会话累计 API 调用次数已达 100 次上限。工具和重试分别计次。请新开会话继续，private-note。'}}
  const parse=(body,info='other')=>turnError({message:JSON.stringify(body),codexErrorInfo:info},true,'pirten')
  const same={message:JSON.stringify(capped),codexErrorInfo:'other'}
  for (const profile of [undefined,'default','demo','pirten-test','notpirten']) {
    assert.equal(relayHandoff(turnError(same,false,profile)),undefined)
  }
  assert.equal(turnError(same,false,'Pirten').sessionLimit,100)
  for (const info of ['other','badRequest',{httpConnectionFailed:{httpStatusCode:400}}]) {
    const failure=parse(capped,info)
    assert.equal(failure.code,'sessionCallLimit')
    assert.deepEqual(relayHandoff(failure),{sessionLimit:100})
    assert.match(publicError(failure),/100 次调用上限/)
    assert.doesNotMatch(JSON.stringify(failure)+publicError(failure),/private-|repair_code|图片/)
  }
  for (const message of ['private-note',undefined]) {
    const failure=parse({...capped,error:{...capped.error,message}})
    assert.deepEqual(relayHandoff(failure),{sessionLimit:true})
    assert.match(publicError(failure),/单会话调用上限/)
    assert.doesNotMatch(publicError(failure),/true|100|private-/)
  }
  for (const info of ['unauthorized','usageLimitExceeded','rateLimitExceeded',{httpConnectionFailed:{httpStatusCode:503}}]) {
    assert.equal(relayHandoff(parse(capped,info)),undefined)
  }
  for (const status of [401,403,429,500]) assert.equal(relayHandoff(parse({...capped,status})),undefined)
  for (const patch of [{code:'insufficient_quota'},{type:'rate_limit_error'}]) {
    assert.equal(relayHandoff(parse({...capped,error:{...capped.error,...patch}})),undefined)
  }
  for (const repair_code of ['account_limit','session_calls_limit_extra',null,42]) {
    const error={...capped.error,message:'本会话累计调用已达 100 次上限，请新开会话继续'}
    assert.equal(relayHandoff(parse({...capped,repair_code,error})),undefined)
  }
  const legacy={message:'本会话累计调用已达 80 次上限，请新开会话继续'}
  assert.equal(parse({status:400,error:legacy}).sessionLimit,80)
  const other={message:JSON.stringify({status:400,repair_code:'unrelated',error:legacy})}
  assert.equal(turnError(other,false,'demo').sessionLimit,80)
})

test('单会话调用上限仅提取次数，不能把其他额度、鉴权或参数错误当成交接信号',()=>{
  const text='本会话累计调用已达 100 次上限，请新开会话继续（private-test-detail）'
  const rounds='当前会话已达到 80 轮上限，请新开会话继续（private-test-detail）'
  assert.deepEqual(relayHandoff(turnError({message:rounds})),{sessionLimit:80})
  const message=JSON.stringify({status:400,error:{code:'invalid_request_error',message:text}})
  for (const error of [{message,codexErrorInfo:'other'},{message:text,codexErrorInfo:'badRequest'},
    {message,codexErrorInfo:{httpConnectionFailed:{httpStatusCode:400}}}]) {
    const failure=turnError(error,true)
    assert.equal(failure.code,'sessionCallLimit')
    assert.match(publicError(failure),/100 次调用上限/)
    assert.doesNotMatch(publicError(failure),/private-test-detail|图片/)
  }
  for (const error of [{message:'今日累计调用已达 100 次上限'},{message:'账户可用额度不足'},{message:'{'+text},
    {message:'当前账户已达 100 轮上限'},{message:'今日已达 100 轮上限'},{message:'当前会话已达 0 轮上限'},
    {message:rounds,codexErrorInfo:'rateLimitExceeded'},{message:JSON.stringify({status:429,error:{message:rounds}})},
    {message,codexErrorInfo:'rateLimitExceeded'},{message,codexErrorInfo:'unauthorized'},
    {message:JSON.stringify({status:429,error:{message:text}})},
    {message:JSON.stringify({error:{code:'insufficient_quota',message:text}})},
    {message:'invalid request: '+text},{message:'X'.repeat(8192)+text}]) {
    const failure=turnError(error)
    assert.equal(failure.sessionLimit,undefined)
    assert.doesNotMatch(publicError(failure),/private-test-detail/)
  }
})

test('轮数上限允许续开指令后的说明变动，仍严格校验首句、状态和错误类型',()=>{
  const text='当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。'
  const wrap=(message,status=400,code='invalid_request_error')=>JSON.stringify({status,type:'error',error:{code,type:code,message}})
  for (const message of [text,wrap(text),wrap('本会话累计调用已达到 100 次上限，请直接新开一个会话继续。private-note')]) {
    const failure=turnError({message,codexErrorInfo:'other'})
    assert.deepEqual(relayHandoff(failure),{sessionLimit:100})
    assert.doesNotMatch(failure.message,/计分|工作|历史助手|private-note/)
  }
  for (const message of [wrap(text,429),wrap(text,403),wrap(text,400,'insufficient_quota'),
    wrap('今日额度不足。'+text),wrap('当前会话已达 100 轮上限，请检查余额。'),wrap('当前会话已达 100 轮上限，请新开会话继续前先充值。'),
    wrap('本站不支持上下文压缩，请新开会话继续。其他错误')]) {
    assert.equal(relayHandoff(turnError({message})),undefined)
  }
})

test('仅识别明确拒绝上下文压缩的中转错误，不泄露响应内容或将其他压缩失败当成交接信号',()=>{
  const prefix='Error running remote compact task: '
  const text='本站不支持上下文压缩，请直接新开一个会话继续（private-test-detail）'
  const body={status:400,type:'error',error:{code:'invalid_request_error',type:'invalid_request_error',message:text}}
  const message=prefix+JSON.stringify(body)
  for (const error of [{message,codexErrorInfo:'other'},{message:JSON.stringify(body),codexErrorInfo:'badRequest'},
    {message:prefix+text},{message:text,codexErrorInfo:{httpConnectionFailed:{httpStatusCode:400}}}]) {
    const failure=turnError(error,true)
    assert.equal(failure.code,'compactionUnsupported')
    assert.deepEqual(relayHandoff(failure),{compactionUnsupported:true})
    assert.match(publicError(failure),/不支持上下文压缩/)
    assert.doesNotMatch(publicError(failure),/private-test-detail|图片|invalid_request_error/)
  }
  for (const error of [{message:prefix+'请求超时'},{message:prefix+'上下文压缩失败'},{message:'其他错误：'+text},
    {message:prefix+'{'+text},{message:prefix+'X'.repeat(8192)+text},
    {message,codexErrorInfo:'unauthorized'},{message,codexErrorInfo:'rateLimitExceeded'},
    {message,codexErrorInfo:{httpConnectionFailed:{httpStatusCode:503}}},
    {message:prefix+JSON.stringify({...body,status:429})},
    {message:prefix+JSON.stringify({error:{code:'insufficient_quota',message:text}})}]) {
    const failure=turnError(error)
    assert.equal(relayHandoff(failure),undefined)
    assert.doesNotMatch(publicError(failure),/private-test-detail/)
  }
})

test('提问接口只接受当前问题，不接受客户端提供的历史、原生线程或路径', () => {
  const valid = {id:'5ba40aab-0aa2-4379-8dd3-bf124f835f52',profile:'demo',prompt:'你好',route:'',revision:0,model:'',effort:''}
  validateChat(valid)
  for (const invalid of [{prompt:''},{prompt:'a'.repeat(64001)},{history:[]},
    {history:[{role:'user',text:'旧问题'},{role:'assistant',text:'旧回答'}]},
    {threadId:valid.id},{path:'/tmp'},{command:'invalid'},{model:[]},{effort:'unsupported'},{id:'..'}]) {
    assert.throws(()=>validateChat({...valid,...invalid}),WebError)
  }
})
