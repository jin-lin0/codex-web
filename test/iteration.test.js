import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import { runAnalysisAttempts } from '../src/iteration.js'

function setup(t,timeoutMinutes=30) {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const events=[],controller=new AbortController()
  const options={signal:controller.signal,timeoutMinutes,emit:e=>events.push(e),queued:()=>false}
  const run=attempt=>runAnalysisAttempts(options,attempt)
  return {options,controller,events,run}
}

test('独立分析在有效进展后可超过五分钟，连续空闲五分钟才停止',async t=>{
  const {run}=setup(t)
  const result=run(async(signal,progress)=>{
    t.mock.timers.tick(290000)
    progress()
    t.mock.timers.tick(299999)
    assert.equal(signal.aborted,false)
    t.mock.timers.tick(1)
    assert.equal(signal.aborted,true)
  })
  await assert.rejects(result,/连续 5 分钟无新进展/)
})

test('持续有进展也受分析总时限约束，等待重试不会重置总时限',async t=>{
  const {run,events}=setup(t,6)
  const result=run(async(signal,progress)=>{
    t.mock.timers.tick(240000)
    progress()
    t.mock.timers.tick(119000)
    throw Object.assign(new Error(),{retryAnalysis:true})
  })
  await settle()
  assert.equal(events.length,1)
  t.mock.timers.tick(1000)
  await assert.rejects(result,/6 分钟总时限/)
})

test('分析最多重试两次，停止和补充消息可阻止下次请求',async t=>{
  const {run,events,controller,options}=setup(t)
  const calls=[]
  const fail=async(_,progress,n)=>{
    calls.push(n)
    throw Object.assign(new Error('网关错误'),{retryAnalysis:true})
  }
  const result=run(fail)
  await settle()
  t.mock.timers.tick(4999)
  await settle()
  assert.equal(calls.length,1)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(calls.length,2)
  t.mock.timers.tick(15000)
  await assert.rejects(result,/网关错误/)
  assert.deepEqual(calls,[0,1,2])
  assert.equal(events.length,2)
  let pending=false
  options.queued=()=>pending
  const queued=run(fail)
  await settle()
  pending=true
  t.mock.timers.tick(5000)
  assert.equal(await queued,null)
  pending=false
  const stopped=run(fail)
  await settle()
  controller.abort()
  await assert.rejects(stopped,{name:'AbortError'})
  assert.deepEqual(calls,[0,1,2,0,0])
})
