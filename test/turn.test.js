import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import { runTurn, updateHandoffCounts } from '../src/turn.js'

// Replay CLI notifications deterministically. No shell commands are executed.
function turn(calls=98) {
  const events=[], requests=[], controller=new AbortController()
  const rpc={async call(method) {
    requests.push(method)
    return {turn:{id:'turn'}}
  }}
  const session={threadId:'thread',rpc,info:{},project:{paths:[]},policy:{auto:true,prepare:70,force:99},
    stats:{calls,goal:{state:'running',used:0,limit:5}}}
  const result=runTurn(session,'继续',{},e=>events.push(e),()=>{},controller.signal)
  const ids={turnId:'turn',threadId:session.threadId}
  const emit=(method,data)=>rpc.onEvent(method,{...ids,...data})
  const start=(id,command)=>emit('item/started',{item:{type:'commandExecution',id,commandActions:[{command}]}})
  const output=(itemId,delta)=>emit('item/commandExecution/outputDelta',{itemId,delta})
  const complete=(status,error)=>emit('turn/completed',{turn:{id:ids.turnId,status,error}})
  emit('turn/started')
  return {session,events,requests,controller,ids,emit,start,output,complete,result}
}

test('较早的回复延迟修正时，记录原结尾位置，包含前文及段落分隔符',async()=>{
  const {emit,events,complete,result}=turn(0)
  const delta=(itemId,delta)=>emit('item/agentMessage/delta',{itemId,delta})
  delta('first','第一段')
  delta('middle','修正前')
  delta('last','第三段')
  emit('item/completed',{item:{type:'agentMessage',id:'middle',text:'改'}})
  assert.deepEqual(events.at(-1),{type:'replace',text:'第一段\n\n改\n\n第三段',previousEnd:'第一段\n\n修正前'.length})
  complete('completed')
  await result
})

test('上下文使用最近一次用量和 CLI 实际报告的窗口，不使用累计用量或固定窗口',async()=>{
  const {session,emit,complete,result}=turn(0)
  const usage=(last,window)=>emit('thread/tokenUsage/updated',{tokenUsage:{
    last:{totalTokens:last},total:{totalTokens:600000},modelContextWindow:window}})
  usage(129201,258400)
  assert.equal(session.stats.context,51)
  assert.equal(session.stats.contextTokens,129201)
  assert.equal(session.stats.contextWindow,258400)
  usage(120,undefined)
  assert.equal(session.stats.context,undefined)
  assert.equal(session.stats.contextWindow,undefined)
  usage(256000,128000)
  emit('item/completed',{item:{type:'agentMessage',id:'answer',text:'完成。'}})
  complete('completed')
  await result
  assert.equal(session.stats.context,100)
  assert.equal(session.stats.contextWindow,128000)
})

test('已输出本地地址的多个预览服务不阻塞强制交接，仍需等待浏览器、写入和审批',async()=>{
  const {session,requests,events,ids,emit,start,output,complete,result}=turn()
  start('vite','ls -d node_modules; pnpm preview --host 127.0.0.1 --port 4308')
  output('vite','Local: \x1b[36mhttp://127.0.')
  await settle()
  assert.deepEqual(requests,['turn/start'])
  start('node','cat > "$T/production.cjs" <<EOF\nconst server=http.createServer(handler)\nserver.listen(0)\nEOF\nnode "$T/production.cjs"')
  output('vite','0.1:\x1b[1m4308\x1b[0m/\n')
  await settle()
  assert.deepEqual(requests,['turn/start'])
  const browser={id:'check',type:'dynamicToolCall',tool:'browser_check'}
  const patch={id:'write',type:'fileChange',changes:[]}
  emit('item/started',{item:browser})
  emit('item/started',{item:patch})
  output('node','http://127.0.0.1:54321/\n')
  emit('item/completed',{item:browser})
  await settle()
  assert.deepEqual(requests,['turn/start'])
  session.rpc.onRequest({id:1,method:'item/tool/requestUserInput',
    params:{...ids,itemId:'ask',questions:[{id:'choice',question:'继续吗？'}]}},()=>{})
  emit('item/completed',{item:patch})
  await settle()
  assert.deepEqual(requests,['turn/start'])
  session.approvals.answer(events.find(e=>e.type==='approval').requestId,['继续'])
  await settle()
  assert.deepEqual(requests,['turn/start','turn/interrupt'])
  assert.doesNotMatch(JSON.stringify(events),/54321|4308|production\.cjs/)
  complete('interrupted')
  await result
  assert.equal(session.forced,true)
})

test('自定义 Python 预览须等地址就绪，且不能跳过同时执行的工作簿验证',async()=>{
  const {session,start,output,emit,complete,requests,result}=turn()
  start('preview',`cat > serve.py <<'PY'
from http.server import ThreadingHTTPServer
server=ThreadingHTTPServer(('127.0.0.1',0),Report)
server.serve_forever()
PY
"$P" -u serve.py`)
  await settle()
  assert.deepEqual(requests,['turn/start'])
  start('work','python3 -u finishbook.py && python3 -u validatebook.py')
  output('preview','http://127.0.')
  output('preview','0.1:41019/')
  await settle()
  assert.deepEqual(requests,['turn/start'])
  emit('item/completed',{item:{type:'commandExecution',id:'work',status:'completed'}})
  await settle()
  assert.deepEqual(requests,['turn/start','turn/interrupt'])
  complete('interrupted')
  await result
  assert.equal(session.forced,true)
})

test('延迟输出地址的服务不能吞掉浏览器批次，也不能在浏览器结束前打断',async()=>{
  const {session,start,output,emit,complete,requests,result}=turn(97)
  start('preview','python3 -u serve.py')
  const item={id:'page',type:'dynamicToolCall',tool:'browser_check'}
  emit('item/started',{item})
  output('preview','http://127.0.0.1:5000/')
  output('preview','http://127.0.0.1:5000/')
  await settle()
  assert.equal(session.stats.calls,99)
  assert.deepEqual(requests,['turn/start','turn/steer'])
  emit('item/completed',{item})
  await settle()
  assert.deepEqual(requests,['turn/start','turn/steer','turn/interrupt'])
  complete('interrupted')
  await result
})

test('构建、测试和后续有其他操作的命令即使打印本机网址也要等待完成',async()=>{
  const {start,output,emit,complete,requests,result}=turn()
  const commands=['pnpm test','vite build','pnpm dev && npm test','echo pnpm preview','node test.js',
    'python3 -u train.py','python3 serve.py && python3 validatebook.py','python3 serve.py | tee serve.log','echo python3 preview.py']
  for (const command of commands) {
    start(command,command)
    output(command,'http://localhost:4308/')
    await settle()
    assert.deepEqual(requests,['turn/start'])
    emit('item/completed',{item:{id:command,type:'commandExecution'}})
  }
  await settle()
  assert.deepEqual(requests,['turn/start','turn/interrupt'])
  complete('interrupted')
  await result
})

test('58 次提醒一次，70 次不再提醒，75 次等构建结束后强制交接',async()=>{
  const {session,requests,emit,start,complete,result}=turn(57)
  Object.assign(session.policy,{prepare:58,force:75})
  start('build','pnpm build')
  await settle()
  assert.deepEqual(requests,['turn/start','turn/steer'])
  for (let calls=58;calls<=75;calls++) {
    emit('thread/tokenUsage/updated',{tokenUsage:{}})
    await settle()
    assert.deepEqual(requests,['turn/start','turn/steer'])
  }
  emit('item/completed',{item:{type:'commandExecution',id:'build',status:'completed',exitCode:0}})
  await settle()
  assert.deepEqual(requests,['turn/start','turn/steer','turn/interrupt'])
  complete('interrupted')
  await result
})

test('运行中调整次数不会重复计数或提醒，强制交接仍等工具结束并复核新阈值',async()=>{
  const {session,events,requests,emit,start,complete,result}=turn(50)
  const change=(prepare,force)=>updateHandoffCounts(session,{prepare,force})
  start('build','pnpm build')
  change(51,60)
  change(50,51)
  await settle()
  assert.equal(session.stats.calls,51)
  assert.equal(session.stats.force,51)
  assert.equal(events.filter(e=>e.status?.includes('交接提醒')).length,1)
  assert.deepEqual(requests,['turn/start','turn/steer'])
  emit('item/completed',{item:{type:'commandExecution',id:'build',status:'completed',exitCode:0}})
  change(58,75)
  await settle()
  assert.deepEqual(requests,['turn/start','turn/steer'])
  change(50,51)
  await settle()
  assert.deepEqual(requests,['turn/start','turn/steer','turn/interrupt'])
  complete('interrupted')
  await result
  assert.equal(session.forced,true)
  assert.equal(session.refreshHandoff,null)
})

test('第 99 次调用仍在等待前台测试，服务商确认已达 100 轮上限后交接',async()=>{
  const {session,requests,start,emit,complete,result}=turn(98)
  start('tests','pnpm test')
  emit('item/completed',{item:{type:'agentMessage',id:'progress',phase:'commentary',text:'检查结束后单独复跑。'}})
  for (const calls of [99,100]) {
    emit('thread/tokenUsage/updated',{tokenUsage:{}})
    await settle()
    assert.equal(session.stats.calls,calls)
  }
  assert.deepEqual(requests,['turn/start'])
  const error={codexErrorInfo:'other',message:'当前会话已达 100 轮上限，请新开会话继续'}
  emit('error',{willRetry:false,error})
  assert.ok(!session.forced)
  complete('failed',error)
  await result
  assert.equal(session.forced,true)
  assert.equal(session.stats.sessionLimit,100)
})

test('只有已确认失败的轮次可以按会话上限交接，重试、断连和手动停止都不会续做',async()=>{
  const error={codexErrorInfo:'other',message:'本会话累计调用已达 100 次上限，请新开会话继续'}
  const retry=turn(1)
  retry.emit('error',{willRetry:true,error})
  retry.complete('failed',{codexErrorInfo:'rateLimitExceeded'})
  await assert.rejects(retry.result,/请求过于频繁/)
  const disconnected=turn(1)
  disconnected.emit('error',{willRetry:false,error})
  disconnected.session.rpc.onClose()
  await assert.rejects(disconnected.result,{code:'sessionCallLimit'})
  const stopped=turn(1)
  stopped.controller.abort()
  stopped.complete('failed',error)
  await assert.rejects(stopped.result,{code:'sessionCallLimit'})
  for (const t of [retry,disconnected,stopped]) assert.ok(!t.session.forced)
})

test('持续目标仅在 CLI 确认临时故障且仍有预算时安排复查',async()=>{
  for (const [codexErrorInfo,code] of [['rateLimitExceeded','rateLimit'],['serverOverloaded','unavailable'],
    [{httpConnectionFailed:{httpStatusCode:408}},'unavailable'],[{httpConnectionFailed:{httpStatusCode:503}},'unavailable']]) {
    const t=turn(0)
    t.session.policy.auto=false
    t.session.stats.goal.persistent=true
    t.complete('failed',{codexErrorInfo})
    await t.result
    assert.deepEqual(t.session.goalAnswer,{state:'wait',text:'',retry:code})
    assert.equal(t.session.forced,undefined)
  }
  for (const reason of ['unauthorized','usageLimitExceeded','contentPolicyViolation','stop','tool','limit','disconnect','approval']) {
    const t=turn(0)
    t.session.stats.goal.persistent=true
    if (reason==='stop') t.controller.abort()
    if (reason==='tool') t.start('pending','pnpm test')
    if (reason==='limit') t.session.stats.goal.used=5
    if (reason==='approval') t.session.rpc.onRequest({id:1,method:'item/tool/requestUserInput',
      params:{...t.ids,itemId:'ask',questions:[{id:'choice',question:'继续吗？'}]}},()=>{})
    if (reason==='disconnect') t.session.rpc.onClose()
    else t.complete('failed',{codexErrorInfo:['stop','tool','limit','approval'].includes(reason)?'serverOverloaded':reason})
    await assert.rejects(t.result)
    assert.equal(t.session.goalAnswer,undefined)
  }
})

test('上限错误不会覆盖完成、受阻标记或待回答的问题',async()=>{
  const error={codexErrorInfo:'other',message:'本会话累计调用已达 100 次上限'}
  for (const text of ['【目标完成】','【目标受阻】',null]) {
    const t=turn(2)
    if (text) t.emit('item/completed',{item:{type:'agentMessage',id:'answer',text}})
    else t.session.rpc.onRequest({id:1,method:'item/tool/requestUserInput',
      params:{...t.ids,itemId:'ask',questions:[{id:'choice',question:'继续吗？'}]}},()=>{})
    t.complete('failed',error)
    await assert.rejects(t.result,{code:'sessionCallLimit'})
    assert.ok(!t.session.forced)
  }
})

test('压缩拒绝通知要等失败确认，最终限流或新线程首个请求仍被拒时不再交接',async()=>{
  const error={codexErrorInfo:'other',message:'Error running remote compact task: 本站不支持上下文压缩'}
  const confirmed=turn(88)
  confirmed.emit('error',{willRetry:false,error})
  assert.ok(!confirmed.session.forced)
  confirmed.complete('failed',null)
  await confirmed.result
  assert.equal(confirmed.session.forced,true)
  assert.equal(confirmed.session.stats.compactionUnsupported,true)

  const limited=turn(88)
  limited.emit('error',{willRetry:false,error})
  limited.complete('failed',{codexErrorInfo:'rateLimitExceeded'})
  await assert.rejects(limited.result,/请求过于频繁/)
  assert.ok(!limited.session.forced)
  assert.equal(limited.session.stats.compactionUnsupported,undefined)

  const repeated=turn(0)
  repeated.session.rotated=true
  repeated.complete('failed',error)
  await assert.rejects(repeated.result,{code:'compactionUnsupported'})
  assert.ok(!repeated.session.forced)
})

test('分析只按本轮真实进展重置空闲时间，拒绝重放活动工具、断连或认证失败',async()=>{
  const live=turn(0)
  live.session.analysis=true
  let ticks=0
  live.session.onProgress=()=>ticks++
  live.emit('item/reasoning/textDelta',{threadId:'elsewhere',delta:'忽略'})
  live.emit('item/reasoning/textDelta',{turnId:'other',delta:'忽略'})
  live.emit('item/commandExecution/outputDelta',{delta:''})
  live.emit('error',{willRetry:true})
  assert.equal(ticks,0)
  live.emit('item/reasoning/textDelta',{delta:'继续'})
  live.start('one','ls')
  live.output('one','结果')
  live.emit('item/agentMessage/delta',{itemId:'a',delta:'收到'})
  assert.equal(ticks,4)
  const failure={codexErrorInfo:{httpConnectionFailed:{httpStatusCode:503}}}
  live.complete('failed',failure)
  await assert.rejects(live.result,e=>e.code==='unavailable' && !e.retryAnalysis)
  for (const code of [502,503,429,401,400]) {
    const attempt=turn(0)
    attempt.session.analysis=true
    attempt.complete('failed',{codexErrorInfo:{httpConnectionFailed:{httpStatusCode:code}}})
    await assert.rejects(attempt.result,e=>!!e.retryAnalysis===[502,503,429].includes(code))
  }
  const disconnected=turn(0)
  disconnected.session.analysis=true
  disconnected.emit('error',{error:failure})
  disconnected.session.rpc.onClose()
  await assert.rejects(disconnected.result,e=>e.code==='unavailable' && !e.retryAnalysis)
})
