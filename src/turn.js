import { WebError, turnError } from './validation.js'
import { Approvals } from './approvals.js'
import { projectActivity } from './activity.js'
import { goalAnswer, goalReminder, handoffReminder } from './goal.js'
import { browserCheck, browserTool } from './browser.js'
import { teamToolNames } from './team-tools.js'
import { shouldRotate, contextDue, prepareDue } from './policy.js'
import { relayHandoff } from '../public/rules.js'

const userInput = (text, images=[]) => [...images.map(url=>({type:'image',url})),{type:'text',text,text_elements:[]}]

// Only consider the last command. A build/test that happens to print a URL
// must still finish, as must any work following a preview in the same shell.
function previewCommand(item) {
  const command = (item.commandActions?.at(-1)?.command || item.command || '').trim()
  const last = command.split(/;|&&|\n/).at(-1).trim().replace(/\s+/g,' ')
  if (/[|&<>]/.test(last)) return false
  if (/^(?:npm|pnpm|yarn|bun) (?:run )?(?:dev|preview|serve)(?: |$)/.test(last)) return true
  if (/^(?:npx )?vite(?: preview| serve)?(?: -|$)/.test(last)) return true
  if (/^python3? -m http\.server(?: |$)/.test(last)) return true
  // Accept a simple preview script launch, including a quoted virtualenv
  // interpreter such as "$P" -u serve.py. Do not classify arbitrary Python
  // files by a URL in their output or by server code earlier in the shell.
  const python=last.match(/^(?:["']?(?:[\w./-]+\/)?python(?:3(?:\.\d+)?)?["']?|"?\$(?:P|PY|PYTHON)"?) (?:-u )?["']?((?:[\w./-]+\/)?(?:serve|server|preview)\.py)["']?$/)
  if (python) return python[1]
  return /^node ["']?[\w$./-]+\.[cm]?js["']?(?: |$)/.test(last)
    && /\bcreateServer\s*\(/.test(command) && /\.listen\s*\(/.test(command)
}

export function steerTurn(session, text, images) {
  return session.rpc.call('turn/steer',{threadId:session.threadId,
    expectedTurnId:session.activeTurn,input:userInput(text,images)},'当前任务已结束或不能补充，请作为下一轮发送。')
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

export function updateHandoffCounts(session, {prepare,force}) {
  const {policy,stats}=session
  if (policy.prepare===prepare && policy.force===force) return false
  Object.assign(policy,{prepare,force})
  stats.force=policy.auto ? force : null
  session.refreshHandoff?.()
  return true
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
    const activity = session.project && projectActivity(session.project, emit, session.capture)
    session.approvals = approvals
    let turnId, lastMessage, outputSize = 0
    const { stats, policy } = session
    const base = stats.calls
    let notified = base >= policy.prepare
    let finished = false, errorTimer
    let scheduled, forcing=false, answering=false
    let notifications = 0, toolBatches = 0
    const activeTools = new Set()
    const mustRotate=()=>shouldRotate(policy,stats.calls) || contextDue(policy,stats)
    const previews = new Map()
    function previewReady(id) {
      // The CLI still owns the process and shuts it down with the turn.
      const preview=previews.get(id)
      previews.delete(id)
      activeTools.delete(id)
      // An already running server hid the start of a browser tool batch.
      // Count it once, only after the preview is confirmed. meter() still
      // reconciles this fallback with actual usage notifications.
      if (preview?.browserBatch) {
        toolBatches++
        meter()
      }
      scheduleHandoff()
    }
    function previewOutput(id, delta) {
      const preview=previews.get(id)
      if (!preview || typeof delta !== 'string') return
      const output = (preview.tail + delta).replace(/\x1b\[[0-9;]*m/g,'')
      if (!/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}\b|Serving HTTP on \S+ port \d+/.test(output)) {
        // CLI may split a local URL across output events.
        preview.tail=output.slice(-80)
        return
      }
      previewReady(id)
    }
    function browserProject() {
      // Some CLI versions buffer output from long-running TTY commands until
      // exit. Only credit a verified listener to a unique pending launch.
      const candidates=[...previews].filter(([,p])=>typeof p.script==='string')
      if (!candidates.length) return session.project
      return {...session.project,onPreviewScript(script){
        const matches=candidates.filter(([id,p])=>p.script===script && previews.get(id)===p)
        if (matches.length===1) previewReady(matches[0][0])
      }}
    }
    let priorTotal = session.cliTotal
    function meter(usage) {
      if (usage) {
        notifications++
        stats.responses=(stats.responses || 0)+1
      }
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
          session.onProgress?.()
        }
      }
      if (Number.isSafeInteger(last) && last>=0 && Number.isSafeInteger(usage.modelContextWindow) && usage.modelContextWindow>0) {
        stats.contextTokens = last
        stats.contextWindow = usage.modelContextWindow
        stats.context = Math.min(100,Math.ceil(last / stats.contextWindow * 100))
      } else if (usage) {
        delete stats.contextTokens
        delete stats.contextWindow
        delete stats.context
      }
      refreshHandoff()
    }
    // A settings change rechecks the last measurements without counting a
    // new response or disturbing the current tool, approval or answer.
    session.refreshHandoff=refreshHandoff
    function refreshHandoff() {
      stats.contextDue=contextDue(policy,stats)
      emit({type:'usage',stats:{...stats}})
      if (!notified && prepareDue(policy,stats)) {
        notified = true
        if (!finished) emit({type:'activity',status:'已到交接提醒阈值，等待当前步骤完成…'})
      }
      if (finished) return
      if (stats.goal && mustRotate()) scheduleHandoff()
      else if (activeTools.size) prepareHandoff()
    }
    // Allow adjacent tool/turn events to settle. Interrupt the CLI turn only;
    // aborting the job itself would also cancel the next thread.
    function scheduleHandoff() {
      if (scheduled || finished || !stats.goal || !mustRotate()) return
      scheduled=setImmediate(()=>{
        scheduled=null
        if (finished || !mustRotate() || !session.activeTurn || session.interrupting || browser.signal.aborted ||
          session.turnError || activeTools.size || approvals?.waiting || browser.running.size || answering) return
        forcing=true
        emit({type:'activity',status:stats.contextDue?'上下文达到强制交接阈值，正在保存进度…':'已达强制交接次数，正在保存进度…'})
        interruptTurn(session)
      })
    }
    function prepareHandoff() {
      if (!prepareDue(policy,stats) || !session.project ||
        !session.activeTurn || session.interrupting || session.preparing) return
      session.preparing = true
      // Only steer a working turn. Do not send a stand-alone model request to
      // summarize a finished answer or treat every completion as more work.
      steerTurn(session,stats.goal ? goalReminder : handoffReminder)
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
      if (session.analysis) session.answer={text:messages.get(lastMessage) || ''}
      else if (!session.project && turnId) {
        session.answer = {role:'assistant',text:[...messages.values()].join('\n\n'),
          provider:session.info.providerName,model:options.model,effort:options.effort,usage:stats.turnTokens,
          ...(session.interrupted && {stopped:true})}
      }
      clearImmediate(scheduled)
      clearTimeout(session.killTimer)
      clearTimeout(errorTimer)
      session.refreshHandoff = null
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
    function failedTurn(turn) {
      // Some CLI versions only send details on the preceding error event.
      // An explicit final error takes precedence over that earlier report.
      const info = turn.error?.codexErrorInfo
      const reported = turn.error?.message || (info && info !== 'other')
      const failure = !reported && session.turnError || turnError(turn.error,session.hasImages,rpc.profile)
      const reason = relayHandoff(failure)
      if (turn.status!=='failed' || !session.project || !session.activeTurn) return fail(failure)
      if (session.analysis) {
        // A disconnect or an error notification alone cannot confirm that a
        // tool has stopped. Only a terminal failure can authorize a new turn.
        if (!browser.signal.aborted && !approvals.waiting && !activeTools.size &&
            !browser.running.size && ['rateLimit','unavailable'].includes(failure.code)) failure.retryAnalysis=true
        return fail(failure)
      }
      if (reason) {
        Object.assign(stats,reason)
        emit({type:'usage',stats:{...stats}})
      }
      // A terminal failure has already ended the turn. Reuse the normal
      // persisted handoff and budget, but never spin on an empty new thread.
      const noProgress = session.rotated && stats.calls===0
      const state = goalAnswer(messages.get(lastMessage) || '').state
      if (session.teamGuard || !stats.goal || browser.signal.aborted || approvals.waiting ||
          (state && state!=='continue')) return fail(failure)
      if (reason && policy.auto && !noProgress) {
        session.forced = true
      } else if (stats.goal.persistent && stats.goal.used<stats.goal.limit && !session.interrupting &&
          !activeTools.size && !browser.running.size && ['rateLimit','unavailable'].includes(failure.code)) {
        // Resume after a saved, terminal failure. Never replay the original
        // request or make assumptions about a CLI that simply disconnected.
        session.goalAnswer={state:'wait',text:'',retry:failure.code}
        emit({type:'warning',message:failure.message})
      } else return fail(failure)
      clear()
      resolve(stats.turnTokens)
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
      session.onProgress?.()
      if (first) lastMessage = id
      if (id === lastMessage && (append || next.startsWith(old))) {
        const part = append ? text : next.slice(old.length)
        emit({ type: 'delta', text: (first && messages.size > 1 ? '\n\n' : '') + part })
      } else {
        // A late completion can correct an earlier assistant item. Mark its
        // previous end so later user inputs move with the following items.
        let previousEnd = old.length
        for (const [key,value] of messages) {
          if (key===id) break
          previousEnd += value.length + 2
        }
        emit({type:'replace',text:[...messages.values()].join('\n\n'),previousEnd})
      }
    }

    rpc.onClose = () => fail(session.stopReason ?? session.turnError ?? new WebError('Codex 已断开，重新发送即可恢复对话。', 502))
    rpc.onRequest = (request, reply) => {
      if (session.analysis || !approvals || !turnId || request.params?.threadId !== threadId || request.params.turnId !== turnId) return false
      const name=request.params.tool
      if (request.method==='item/tool/call' && !request.params.namespace && (name===browserTool.name || teamToolNames.has(name))) {
        if (name!==browserTool.name && !session.coordinator && !session.worker) {
          reply({success:false,contentItems:[{type:'inputText',text:'本轮未授权团队调度。'}]})
          return true
        }
        const pending=name===browserTool.name ? browserCheck(request.params.arguments,browserProject(),browser.signal)
          : session.worker ? session.worker.owner.workerCall(session.worker,name,request.params.arguments,browser.signal)
          : session.coordinator.call(name,request.params.arguments,browser.signal)
        browser.running.add(pending)
        pending.then(result=>{
          browser.running.delete(pending)
          if (!browser.signal.aborted && session.activeTurn===turnId) reply(result)
          scheduleHandoff()
        })
        return true
      }
      return approvals.request(request, reply)
    }
    rpc.onEvent = (method, event) => {
      if (event.threadId !== threadId) return
      const id = event.turnId ?? event.turn?.id
      if (turnId && id && turnId !== id) return
      if (session.onProgress && (
        (method==='item/started' || method==='item/completed') && event.item?.type && event.item.type!=='userMessage' ||
        event.delta && ['item/reasoning/summaryTextDelta','item/reasoning/textDelta','item/commandExecution/outputDelta',
          'item/fileChange/outputDelta','item/plan/delta'].includes(method)
      )) session.onProgress()
      if (method === 'turn/started') begin(id)
      if (method === 'model/rerouted' && session.pinnedModel) {
        return fail(new WebError(session.analysis?'指定的分析模型不可用。':'指定的摘要模型不可用。',502))
      }
      if (approvals) {
        approvals.observe(method, event)
        session.verification?.observe(method,event.item)
        session.files?.observe(method,event.item)
        activity(method, event)
        const tool = event.item?.type
        if (method==='item/commandExecution/outputDelta') previewOutput(event.itemId,event.delta)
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
            stats.toolCalls=(stats.toolCalls || 0)+1
            // A provider may omit usage on tool-only responses. Use a local
            // estimate for non-overlapping tool batches until usage arrives.
            if (!activeTools.size) toolBatches++
            else if (preview && activeTools.size===1) {
              const server=previews.get(activeTools.values().next().value)
              if (server) server.browserBatch=true
            }
            activeTools.add(event.item.id)
            const script=tool==='commandExecution' && stats.goal && policy.auto && previewCommand(event.item)
            if (script) {
              previews.set(event.item.id,{script,tail:''})
              previewOutput(event.item.id,event.item.aggregatedOutput)
            }
            meter()
            const teamStatus=tool==='dynamicToolCall' && teamToolNames.has(event.item.tool) && ({
              team_status:'查看成员进度…',team_assign:'正在分派任务…',team_wait:'等待成员完成…',
              team_review:'正在验收成果…',team_share:'正在分享进展…',team_inbox:'查看协作消息…',team_result:'读取成员成果…',team_message:'正在补充成员任务…'
            })[event.item.tool]
            const status = teamStatus || (preview ? '正在验证网页…' : tool === 'commandExecution' ? '正在运行命令…' : tool === 'fileChange' ? '正在编辑文件…' : '正在使用工具…')
            emit({ type: 'activity', status:tool==='sleep'?'正在等待计时结束…':status,phase:tool==='sleep' || event.item.tool==='team_wait'?'waiting':'tool' })
          }
          if (method === 'item/completed') {
            previews.delete(event.item.id)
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
          session.turnError = turnError(event.error,session.hasImages,rpc.profile)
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
        if (event.turn.status !== 'completed') return failedTurn(event.turn)
        if (!outputSize) {
          for (const item of event.turn.items ?? []) {
            if (item.type === 'agentMessage') update(item.id, item.text, false)
          }
        }
        if (!outputSize && stats.goal && mustRotate()) {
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
        clear()
        resolve(stats.turnTokens)
      }
    }
    rpc.call('turn/start', { threadId, input:userInput(prompt,options.images),
      ...turnOptions(options, session.lastOptions ?? session.info) }, 'Codex 拒绝了本次请求，请检查模型和推理强度。')
      .then(result => begin(result.turn.id))
      .catch(fail)
  })
}
