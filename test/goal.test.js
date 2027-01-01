import { test } from 'node:test'
import assert from 'node:assert/strict'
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
  assert.deepEqual(goalAnswer('稍后\n【目标等待 10080 分钟】'),{state:'wait',minutes:10080,text:'稍后'})
  assert.equal(goalAnswer('**复查条件**：检查构建结果\n【目标等待 10分钟】等待发布。').condition,'检查构建结果')
  assert.equal(goalAnswer('【目标等待】复查条件: 检查构建结果').condition,'检查构建结果')
  assert.equal(goalAnswer('**复查条件：**\n【目标等待】').condition,undefined)
  for (const text of ['引用【目标等待】','【目标等待】\n下一行','【目标等待 0分钟】','【目标等待 10081分钟】',
    '【目标继续】或【目标完成】','> 【目标继续】','`【目标继续】`']) assert.deepEqual(goalAnswer(text),{text})
})

test('持续目标复核时仍可处理遗漏，新成果再次复核，达标即停',()=>{
  const goal=new Goal('优化游戏',100,true)
  assert.match(advance(goal,'【目标完成】','verify'),/实际使用场景/)
  assert.match(advance(goal,'发现触控缺口并修复\n【目标继续】','continue'),/比较改进前后的结果/)
  advance(goal,'【目标完成】','verify')
  assert.deepEqual(goal.finish(goalAnswer('复核通过\n【目标完成】')),{state:'complete',used:3,limit:100,persistent:true})
})

test('实机验收先换方向，用户输入不设定时器，补充后可重新规划',()=>{
  const goal=new Goal('优化游戏',10,true)
  assert.match(advance(goal,'【目标等待】等待真实设备条件或用户验收反馈。','replan'),/本轮直接改进/)
  assert.deepEqual(goal.finish(goalAnswer('【等待用户】请提供测试设备。')),{state:'input',used:1,limit:10,persistent:true})
  goal.update('改用模拟器验证')
  advance(goal,'【目标等待】等待模拟器。','replan')
  assert.equal(goal.finish(goalAnswer('【目标等待】等待用户反馈。')).state,'stalled')
})

test('重复或明确无法推进只重新规划一次，缺标记只核对一次，均不创建定时器',()=>{
  for (const [text,steps,end] of [['进展\n【目标继续】',['continue','continue','replan'],'stalled'],
    ['【目标暂停】',['replan'],'stalled'],['无标记',['review'],'unclear'],['【目标受阻】',['review'],'blocked']]) {
    const goal=new Goal('持续验证',20,true)
    for (const step of steps) advance(goal,text,step)
    assert.equal(goal.finish(goalAnswer(text)).state,end)
  }
})

test('外部条件跨交接保留并脱敏，连续两次复查无进展即停，时长或措辞变化不延长次数',()=>{
  const goal=new Goal('验证发布',20,true)
  advance(goal,wait,'replan')
  const request=goalAnswer('复查条件：读取构建记录，token 为 sk-abcdefghijklmnop\n【目标等待 4320分钟】')
  assert.equal(goal.finish(request).minutes,4320)
  goal.step='wait'
  assert.match(goal.next(),/直接检测/)
  assert.match(goal.instructions(true),/读取构建记录/)
  assert.doesNotMatch(goal.instructions(true),/sk-abcdefghijklmnop/)
  assert.equal(goal.finish(goalAnswer(wait)).minutes,10)
  goal.next()
  assert.equal(goal.finish(goalAnswer('仍未发布。\n'+wait)).state,'stalled')
})

test('成功推进或用户补充后重新计算连续等待，不重置续做上限',()=>{
  const goal=new Goal('验证发布',20,true)
  for (const action of ['continue','update']) {
    advance(goal,wait,'replan')
    assert.equal(goal.finish(goalAnswer(wait)).minutes,5)
    goal.step='wait'
    goal.next()
    if (action==='continue') advance(goal,'已验证首版，继续验证下一版本\n【目标继续】','continue')
    else goal.update('改为验证新版本')
    assert.doesNotMatch(goal.instructions(true),/读取构建记录/)
  }
  assert.equal(goal.used,5)
})

test('临时故障独立退避，不占条件复查次数，持续目标仍受停止和续做上限约束',()=>{
  const goal=new Goal('验证发布',20,true)
  const transient={state:'wait',text:'',retry:'rateLimit'}
  advance(goal,wait,'replan')
  for (const minutes of [5,10,20,40,80,160,320,360,360]) {
    const result=goal.finish(transient)
    assert.equal(result.minutes,minutes)
    assert.equal(result.retry,'rateLimit')
    goal.step='retry'
    assert.match(goal.next(),/网页目标重试/)
  }
  assert.equal(goal.finish(goalAnswer(wait)).minutes,5)
  goal.next()
  assert.equal(goal.finish(transient).minutes,5)
  goal.next()
  assert.equal(goal.finish(goalAnswer(wait)).minutes,10)
  assert.equal(goal.finish(undefined,true).state,'stopped')
  goal.used=goal.limit
  for (const text of [wait,'【目标继续】','【目标暂停】','【等待用户】']) assert.equal(goal.finish(goalAnswer(text)).state,'limit')
  assert.equal(goal.finish(goalAnswer('【目标完成】')).state,'complete')
  assert.equal(new Goal('普通目标',2).finish(goalAnswer(wait)).state,'blocked')
})
