import { WebError, turnFailure } from './validation.js'
import { Approvals } from './approvals.js'
import { projectActivity } from './activity.js'
import { goalAnswer, goalReminder } from './goal.js'
import { browserCheck, browserTool } from './browser.js'
import { shouldRotate } from './policy.js'

const textInput = text => [{type:'text',text,text_elements:[]}]

export function steerTurn(session, text) {
  return session.rpc.call('turn/steer',{threadId:session.threadId,
    expectedTurnId:session.activeTurn,input:textInput(text)},'当前任务已结束或不能补充，请作为下一轮发送。')
}

export function interruptTurn(session) {
  if (session.interrupting) return
  session.interrupting = true
  const turnId = session.activeTurn
  if (!turnId) return session.rpc.close()
  // Allow the CLI to persist the interrupted turn before releasing its writer.
  session.killTimer = setTimeout(()=>session.rpc.close(),6000).unref()
  session.rpc.call('turn/interrupt',{threadId:session.threadId,turnId},'无法中断任务。')
    .catch(()=>{ if (session.activeTurn === turnId) session.rpc.close() })
}

export function newStats(previous, policy, reset = false) {
  return { calls:0, turnTokens:0,
    totalTokens:previous?.totalTokens || 0, force:policy.auto ? policy.force : null,
    segment:(previous?.segment || 1) + (reset ? 1 : 0) }
}

// turn/start retains overrides on the thread. In particular, effort: null
// keeps the previous effort. Only resetting the mode's reasoning_effort
// restores an unspecified CLI default after a temporary choice.
function turnOptions({ model, effort }, previous) {
  if (!effort && previous?.effort && model) {
    return { collaborationMode: { mode: 'default', settings: {
      model, reasoning_effort: null, developer_instructions: null
    } } }
  }
  return { ...(model && model !== previous?.model ? { model } : {}),
    ...(effort && effort !== previous?.effort ? { effort } : {}) }
}

export async function runTurn(session, prompt, options, emit, started, signal) {
  const close=new AbortController()
  const browser={
    signal:signal ? AbortSignal.any([signal,close.signal]) : close.signal,
    running:new Set()
  }
  try {
    return await executeTurn(session,prompt,options,emit,started,browser)
  } finally {
    close.abort()
    await Promise.allSettled(browser.running)
  }
}

function executeTurn(session, prompt, options, emit, started, browser) {
  const { rpc, threadId } = session
  return new Promise((resolve, reject) => {
    const messages = new Map()
    const approvals = session.project ? new Approvals(event=>{
      emit(event)
      if (event.type==='resolved') scheduleHandoff()
    }, session.project.paths, session.project) : null
    const activity = session.project && projectActivity(session.project.paths, emit, session.capture)
    session.approvals = approvals
    let turnId, lastMessage, outputSize = 0
    const { stats, policy } = session
    const base = stats.calls
    let notified = base >= policy.prepare
    let finished = false, errorTimer
    let scheduled, forcing=false, answering=false
    let notifications = 0, toolBatches = 0
    const activeTools = new Set()
    let priorTotal = session.cliTotal
    function meter(usage) {
      if (usage) notifications++
      stats.calls = base + Math.max(notifications,toolBatches + (finished ? 1 : 0))
      const last = usage?.last?.totalTokens
      const total = usage?.total?.totalTokens
      if (Number.isSafeInteger(total) && total >= 0) {
        // A resumed CLI may carry a total that predates this browser job.
        const delta = priorTotal == null || priorTotal > total ? last : total - priorTotal
        priorTotal = session.cliTotal = total
        if (Number.isSafeInteger(delta) && delta > 0) {
          stats.turnTokens += delta
          stats.totalTokens += delta
        }
      }
      if (Number.isSafeInteger(last) && usage?.modelContextWindow > 0) {
        stats.context = Math.min(100,Math.ceil(last / usage.modelContextWindow * 100))
      }
      emit({type:'usage',stats:{...stats}})
      if (policy.auto && !notified && stats.calls >= policy.prepare) {
        notified = true
        if (!finished) emit({type:'activity',status:'已到交接提醒次数，等待当前步骤完成…'})
      }
      if (finished) return
      if (stats.goal && shouldRotate(policy,stats.calls)) scheduleHandoff()
      else if (activeTools.size) prepareHandoff()
    }
    // Allow adjacent tool/turn events to settle. Interrupt the CLI turn only;
    // aborting the job itself would also cancel the next thread.
    function scheduleHandoff() {
      if (scheduled || finished || !stats.goal || !shouldRotate(policy,stats.calls)) return
      scheduled=setImmediate(()=>{
        scheduled=null
        if (finished || !session.activeTurn || session.interrupting || browser.signal.aborted ||
          session.turnError || activeTools.size || approvals?.waiting || browser.running.size || answering) return
        forcing=true
        emit({type:'activity',status:'已达强制交接次数，正在保存进度…'})
        interruptTurn(session)
      })
    }
    function prepareHandoff() {
      if (!policy.auto || stats.calls < policy.prepare || !session.project ||
        !session.activeTurn || session.interrupting || session.preparing) return
      session.preparing = true
      // Only steer a working turn. Do not send a stand-alone model request to
      // summarize a finished answer or treat every completion as more work.
      steerTurn(session,stats.goal ? goalReminder : '本线程接近交接点。请在当前子任务安全结束后简述进度、文件变更、验证结果和剩余工作，不要创建交接文件。若本次任务确实还有待执行的工作且无需用户决定，请在末尾单独写一行【交接后继续】。已完成或需等待用户时不要加此标记。')
        .then(()=>{ if (!finished) session.prepared = true })
        .catch(()=>{ if (!finished) session.preparing = false })
    }
    function begin(id) {
      if (!finished && id && !turnId) {
        turnId = session.activeTurn = id
        started()
        emit({type:'started'})
      }
    }

    function clear() {
      finished = true
      clearImmediate(scheduled)
      clearTimeout(session.killTimer)
      clearTimeout(errorTimer)
      session.activeTurn = null
      session.approvals = null
      rpc.onRequest = () => false
      rpc.onEvent = () => {}
      rpc.onClose = () => {}
    }
    function fail(error) {
      clear()
      reject(error)
    }
    function update(id, text, append) {
      if (typeof text !== 'string' || typeof id !== 'string') return
      const old = messages.get(id) ?? ''
      if (append ? !text : old === text) return
      const next = append ? old + text : text
      outputSize += next.length - old.length
      if (outputSize > 2000000) return fail(new WebError('回答过长，已停止生成。'))
      const first = !messages.has(id)
      messages.set(id, next)
      if (first) lastMessage = id
      if (id === lastMessage && (append || next.startsWith(old))) {
        const part = append ? text : next.slice(old.length)
        emit({ type: 'delta', text: (first && messages.size > 1 ? '\n\n' : '') + part })
      } else emit({ type: 'replace', text: [...messages.values()].join('\n\n') })
    }

    rpc.onClose = () => fail(session.stopReason ?? new WebError('Codex 已断开，重新发送即可恢复对话。', 502))
    rpc.onRequest = (request, reply) => {
      if (!approvals || !turnId || request.params?.threadId !== threadId || request.params.turnId !== turnId) return false
      if (request.method==='item/tool/call' && !request.params.namespace && request.params.tool===browserTool.name) {
        const pending=browserCheck(request.params.arguments,session.project,browser.signal)
        browser.running.add(pending)
        pending.then(result=>{
          browser.running.delete(pending)
          if (!browser.signal.aborted && session.activeTurn===turnId) reply(result)
        })
        return true
      }
      return approvals.request(request, reply)
    }
    rpc.onEvent = (method, event) => {
      if (event.threadId !== threadId) return
      const id = event.turnId ?? event.turn?.id
      if (turnId && id && turnId !== id) return
      if (method === 'turn/started') begin(id)
      if (method === 'model/rerouted' && session.pinnedModel) {
        return fail(new WebError('指定的摘要模型不可用。',502))
      }
      if (approvals) {
        approvals.observe(method, event)
        activity(method, event)
        const tool = event.item?.type
        if (method==='item/started') answering=tool==='agentMessage'
        if (method==='item/agentMessage/delta') answering=true
        if (method==='item/completed' && tool==='agentMessage') {
          answering=event.item.phase==='final_answer' || !!goalAnswer(event.item.text || '').state
        }
        if (!activeTools.size && ((tool==='reasoning' && method==='item/started') || method==='item/reasoning/summaryTextDelta')) {
          emit({type:'activity',status:'正在思考…'})
        }
        if (method==='item/started' && tool==='contextCompaction') emit({type:'activity',status:'Codex 正在压缩上下文…'})
        if (method==='thread/compacted' || (method==='item/completed' && tool==='contextCompaction')) {
          emit({type:'compacted'})
        }
        const preview=tool==='dynamicToolCall' && !event.item.namespace && event.item.tool===browserTool.name
        if (['commandExecution','fileChange','mcpToolCall','webSearch','dynamicToolCall',
          'collabAgentToolCall','imageGeneration','imageView','sleep'].includes(tool)) {
          if (method === 'item/started') {
            // A provider may omit usage on tool-only responses. Use a local
            // estimate for non-overlapping tool batches until usage arrives.
            if (!activeTools.size) toolBatches++
            activeTools.add(event.item.id)
            meter()
            const status = preview ? '正在验证网页…' : tool === 'commandExecution' ? '正在运行命令…' : tool === 'fileChange' ? '正在编辑文件…' : '正在使用工具…'
            emit({ type: 'activity', status })
          }
          if (method === 'item/completed') {
            activeTools.delete(event.item.id)
            if (!activeTools.size) emit({ type: 'activity', status: '工具执行结束，等待模型响应…' })
          }
        }
        if (method==='item/completed') scheduleHandoff()
      }
      if (method === 'item/agentMessage/delta') update(event.itemId, event.delta, true)
      if (method === 'item/completed' && event.item?.type === 'agentMessage') {
        update(event.item.id, event.item.text, false)
      }
      if (method === 'thread/tokenUsage/updated') meter(event.tokenUsage)
      if (method === 'error') {
        if (event.willRetry) emit({ type: 'retry' })
        else {
          session.turnError = new WebError(turnFailure(event.error?.codexErrorInfo), 502)
          // A terminal error normally precedes turn/completed. Some older
          // CLIs omit completion on transport failures.
          errorTimer ??= setTimeout(()=>fail(session.turnError),3000)
        }
      }
      if (method === 'turn/completed') {
        session.turnId = event.turn.id
        if (event.turn.status === 'completed') {
          finished = true
          meter()
        }
        if (event.turn.status === 'interrupted') {
          session.forced = forcing && !browser.signal.aborted && !session.turnError
          session.interrupted = !session.forced
          clear()
          return resolve(stats.turnTokens)
        }
        if (event.turn.status !== 'completed') {
          return fail(session.turnError || new WebError(turnFailure(event.turn.error?.codexErrorInfo), 502))
        }
        if (!outputSize) {
          for (const item of event.turn.items ?? []) {
            if (item.type === 'agentMessage') update(item.id, item.text, false)
          }
        }
        if (!outputSize && stats.goal && shouldRotate(policy,stats.calls)) {
          session.forced=true
          clear()
          return resolve(stats.turnTokens)
        }
        if (!outputSize) return fail(new WebError('服务没有返回文本，请检查模型或重试。', 502))
        if (stats.goal) {
          const final=messages.get(lastMessage)
          session.goalAnswer=goalAnswer(final)
          if (session.goalAnswer.state) {
            messages.set(lastMessage,session.goalAnswer.text)
            emit({type:'replace',text:[...messages.values()].join('\n\n').trimEnd()})
          }
        } else session.continueTask = session.prepared && /(?:^|\n)【交接后继续】\s*$/.test(messages.get(lastMessage))
        if (!session.project) session.answer = {role:'assistant',text:[...messages.values()].join('\n\n'),
          provider:session.info.providerName,model:options.model,effort:options.effort,usage:stats.turnTokens}
        clear()
        resolve(stats.turnTokens)
      }
    }
    rpc.call('turn/start', { threadId, input:textInput(prompt),
      ...turnOptions(options, session.lastOptions ?? session.info) }, 'Codex 拒绝了本次请求，请检查模型和推理强度。')
      .then(result => begin(result.turn.id))
      .catch(fail)
  })
}
