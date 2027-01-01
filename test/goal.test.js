import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analysisAnswer } from '../src/iteration.js'
import { Goal, goalAnswer } from '../src/goal.js'

function advance(goal,text,expected) {
  const result=goal.finish(goalAnswer(text))
  assert.equal(result.state,expected)
  goal.step=result.state
  return goal.next()
}

const wait='复查条件：读取构建记录，确认新版本已发布\n【目标等待】'

test('状态只取末行开头，保留同一行的说明，不把正文引用或无效时长当成指令',()=>{
  assert.deepEqual(goalAnswer('已验证\n【目标继续】仍有可自行执行的工作。'),{state:'continue',text:'已验证\n仍有可自行执行的工作。'})
  assert.deepEqual(goalAnswer(' 【目标等待】 等待新数据。\n'),{state:'wait',text:'等待新数据。'})
  assert.deepEqual(goalAnswer('【等待用户】请选择设备'),{state:'input',text:'请选择设备'})
  assert.equal(goalAnswer('稍后\n【目标等待 10080 分钟】').state,'wait')
  for (const text of ['引用【目标等待】','【目标等待】\n下一行','【目标等待 0分钟】','【目标等待 10081分钟】',
    '【目标继续】或【目标完成】','> 【目标继续】','`【目标继续】`']) assert.deepEqual(goalAnswer(text),{text})
})

test('只有完成、受阻和旧版等待标记触发分析，重复继续不干预，不开启定时复查',()=>{
  const goal=new Goal('打磨操作手感',100,true)
  for (let i=0;i<8;i++) advance(goal,'进度相同\n【目标继续】','continue')
  assert.equal(goal.used,8)
  assert.equal(goal.finish(goalAnswer('请确认\n【等待用户】')).state,'input')
  for (const text of [wait,'【目标等待 4320分钟】','【目标完成】','【目标暂停】','【目标受阻】']) {
    assert.deepEqual(goal.finish(goalAnswer(text)),{state:'analyze',used:8,limit:100,persistent:true})
  }
  assert.doesNotMatch(goal.instructions(false),/【目标等待|【目标暂停/)
  advance(goal,'无状态','review')
  assert.equal(goal.finish(goalAnswer('仍缺状态')).state,'unclear')
})

test('分析结果须有明确结论，脱敏后交回主模型，用户补充清除当前建议',()=>{
  for (const text of ['','仅有正文','【建议继续】','分析完毕\n【确认完成】\n【建议继续】','建议\n【目标继续】'])
    assert.throws(()=>analysisAnswer(text))
  const goal=new Goal('验证发布',10,true)
  goal.record({text:'sk-abcdefghijklmnop'})
  const result=goal.analyzed(analysisAnswer('补充边界检查 sk-abcdefghijklmnop\n【建议继续】'))
  assert.equal(result.used,0)
  goal.step=result.state
  assert.match(goal.next(),/网页分析建议/)
  assert.match(goal.instructions(false),/补充边界检查/)
  assert.doesNotMatch(goal.instructions(false)+JSON.stringify(goal.reports),/sk-abcdefghijklmnop/)
  goal.update('调整要求')
  goal.step=undefined
  assert.doesNotMatch(goal.instructions(true),/补充边界检查/)
  assert.equal(goal.used,1)
})

test('临时故障独立退避，不占条件复查次数，持续目标仍受停止和续做上限约束',()=>{
  const goal=new Goal('验证发布',20,true)
  const transient={state:'wait',text:'',retry:'rateLimit'}

  for (const minutes of [5,10,20,40,80,160,320,360,360]) {
    const result=goal.finish(transient)
    assert.equal(result.minutes,minutes)
    assert.equal(result.retry,'rateLimit')
    goal.step='retry'
    assert.match(goal.next(),/网页目标重试/)
  }
  advance(goal,'【目标继续】','continue')
  assert.equal(goal.finish(transient).minutes,5)
  assert.equal(goal.finish(undefined,true).state,'stopped')
  goal.used=goal.limit
  for (const text of [wait,'【目标继续】','【目标暂停】','【等待用户】']) assert.equal(goal.finish(goalAnswer(text)).state,'limit')
  assert.equal(goal.finish(goalAnswer('【目标完成】')).state,'complete')
  assert.equal(new Goal('普通目标',2).finish(goalAnswer(wait)).state,'blocked')
})
