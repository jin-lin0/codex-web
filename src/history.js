import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { handoffHeader, readPolicy, redact, contextDue } from './policy.js'
import { goalAnswer, goalReminder, handoffReminder } from './goal.js'
import { displayText } from './details.js'
import { limits, relayHandoff, isElevatedMode } from '../public/rules.js'
import { projectActivity } from './activity.js'
import { check, fields, chatId, profileName, validImage, turnError } from './validation.js'
import { providerData } from './profiles.js'
import { checkThreadPath, indexes, readThread, removeThread, readChanges, readAnalyses, supplements, writeIndex } from './threads.js'

export function conversationRoute(profile, provider, projectId) {
  const target = projectId ? createHash('sha256').update(provider.route + projectId).digest('hex') : provider.route
  return profile + ':' + target
}

function webId(profile, threadId) {
  const hex = createHash('sha256').update(profile + ':' + threadId).digest('hex')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20,32)].join('-')
}

function summarize(record, thread, profile) {
  const preview = thread?.name || record?.name || thread?.preview || record?.preview || '无标题对话'
  const project = record?.project === undefined && thread?.cwd
    ? {name:basename(thread.cwd)} : record?.project
  return {
    id: record?.id || webId(profile,thread.id), profile, native:!!thread,
    name:preview.trim().replace(/\s+/g,' ').slice(0,80), project,
    updated:Math.max((thread?.updatedAt || 0)*1000,record?.updated || 0)
  }
}

// Native turns omit pre-turn injected items. Read only our own marked
// handoff from the validated CLI rollout, never other messages or metadata.
export async function nativeHandoff(thread) {
  const file = await open(thread.path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink!==1) return
    const buffer = Buffer.alloc(Math.min(stat.size,2*1024*1024))
    const {bytesRead} = await file.read(buffer,0,buffer.length,0)
    const lines = buffer.toString('utf8',0,bytesRead).split('\n')
    const meta = JSON.parse(lines.shift())
    if (meta.type!=='session_meta' || meta.payload?.id!==thread.id) return
    for (const line of lines) {
      if (!line) continue
      const {type,payload} = JSON.parse(line)
      if (type==='event_msg' && payload?.type==='task_started') break
      if (type!=='response_item' || payload?.type!=='message' || payload.role!=='user' || payload.content?.length!==1) continue
      const [part] = payload.content
      if (part.type==='input_text' && typeof part.text==='string' && part.text.startsWith(handoffHeader+'\n')) {
        return redact(part.text.slice(0,80000))
      }
    }
  } finally { await file.close() }
}

// Older threads may contain the retired second reminder as a user steer.
const legacyReminder='即将强制交接。请勿再启动长耗时检查或新改造。优先等待已启动的测试和构建返回最终退出码，避免频繁轮询，关闭本次预览并简述未完成项。新线程无法接收旧进程。'

// Only project the same public text and summaries as the live event stream.
// Never pass through raw tool parameters, output, patches or hidden instructions.
function messagesFor(turn, scope, {capture,goal,includeImages,profile}={}) {
  const messages = [], replies = [], steps = []
  let imageCount = 0
  const observe = projectActivity(scope, e => { steps[e.index] = e.step },capture)
  for (const item of turn.items) {
    if (item.type === 'userMessage') {
      const parts = [], images = []
      for (const part of item.content) {
        // CLI records turn/steer as a user message, including our own reminder.
        if (messages.length && part.type==='text' &&
            (goal ? part.text===goalReminder || part.text===legacyReminder : part.text===handoffReminder)) continue
        if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
        if (part.type === 'image' && includeImages && imageCount<limits.images && validImage(part.url)) {
          images.push(part.url)
          imageCount++
        } else if (part.type === 'image' || part.type === 'localImage') parts.push('[图片]')
      }
      if (parts.length || images.length) {
        const user={role:'user',text:parts.join('\n')}
        if (images.length) user.images=images
        if (messages.length) {
          if (replies.length) messages.push({role:'assistant',text:replies.join('\n\n'),interim:true})
          replies.length=0
          user.steer=true
        } else if (goal?.step) user.goalStep=goal.step
        messages.push(user)
      }
    }
    if (item.type === 'agentMessage' && item.text) replies.push(item.text)
    observe('item/completed',{item})
  }
  if (!messages.length) return []
  if (goal && replies.length) replies[replies.length-1]=goalAnswer(replies.at(-1)).text
  const answer = {role:'assistant',text:replies.join('\n\n')}
  if (goal) {
    answer.text=answer.text.trimEnd()
    answer.goalState=goal.state
  }
  if (turn.status==='failed') {
    const failure=turnError(turn.error,false,profile)
    const reason=relayHandoff(failure)
    if (reason) {
      if (goal?.state==='handoff' || goal?.state==='limit') Object.assign(answer,reason)
      else answer.error=failure.message
    }
  }
  if (turn.items.some(item=>item.type==='contextCompaction')) answer.compacted = true
  if (steps.length) answer.steps = steps
  if (turn.status==='failed' && goal?.state==='wait') answer.goalRetry=true
  else if (goal?.state!=='handoff' && (turn.status !== 'completed' || (!answer.text && !goal))) answer.stopped = true
  return [...messages,answer]
}

// Only reuse registered directories for labels. Older transcripts can
// still show ordinary file names without a separate change log.
async function activityOptions(home,record,projects,preview=false) {
  const analyses=record?.hasAnalysis ? await readAnalyses(home,record.id).catch(()=>null) : null
  if (preview) return {analyses}
  const changes=record ? await readChanges(home,record.id).catch(()=>null) : null
  const roots=await Promise.all((record?.additional || []).map(async id=>
    (await projects.resolve(id).catch(()=>null))?.path))
  return {analyses,changes,roots,userHome:await realpath(dirname(home))}
}

async function transcript(rpc, thread, blocks, previous, record, options) {
  const {omitTurn,capture,includeNotes=!!capture,restoreImages,changes,analyses}=options
  // Keep the CLI's lightweight pages for previews, summaries and conversations
  // that never received image input from this app.
  const includeImages = !!record?.nativeImages && (!!capture || restoreImages)
  const notes=record?.handoffNotes || {}
  const messages = []
  const extra = new Map(blocks.map(b => [b.after,b.messages]))
  function append(after) {
    for (const item of extra.get(after) || []) messages.push(item)
    extra.delete(after)
  }
  append(null)
  let last,nextTurns
  const descending=!!(options.recent || options.turnCursor)
  for (const segment of [...previous,thread]) {
    // Do not put home-relative paths from the display into model summaries.
    const scope=options.userHome ? {path:segment.cwd,paths:[segment.cwd,...options.roots],home:options.userHome} : [segment.cwd]
    let cursor=options.turnCursor, boundary = !cursor && ( !!notes[segment.id] || (segment !== previous[0] && previous.length > 0))
    last = undefined
    do {
      const turns=[]
      let pages=0
      do {
        const page=await rpc.call('thread/turns/list',{
          threadId:segment.id,cursor,limit:includeImages ? 10 : 50,sortDirection:descending?'desc':'asc',
          itemsView:'full',deferImages:!includeImages
        },'读取原生会话失败。')
        turns.push(...page.data)
        cursor=page.nextCursor
      } while (descending && cursor && (!options.recent || ++pages<options.recent))
      if (descending) {
        nextTurns=cursor
        if (cursor) boundary=false
        cursor=null
        turns.reverse()
      }
      for (const turn of turns) {
        if (turn.id === omitTurn) continue
        const items = messagesFor(turn,scope,{capture,goal:record?.goalTurns?.[turn.id],includeImages,profile:rpc.profile})
        if (items.length && analyses?.[turn.id]) items.at(-1).analysis=analyses[turn.id]
        if (items.length && changes?.[turn.id]) items.at(-1).changes=changes[turn.id]
        if (!items.length && messages.length && turn.items.some(item=>item.type==='contextCompaction')) {
          messages.at(-1).compacted = true
        }
        if (boundary && items.length) {
          items[0].handoff = true
          const note = notes[segment.id]
          if (note) items[0].handoffNote = {...note, text:includeNotes ? await nativeHandoff(segment).catch(()=>null) : undefined}
          boundary = false
        }
        messages.push(...items)
        append(turn.id)
        last = turn
      }
    } while (cursor)
  }
  check(!extra.size,'原生会话已回退，无法定位仅聊天记录。',409)
  return {messages,last,nextTurns}
}

export async function readNative(rpc,home,threadId,provider,archived = false) {
  const {thread} = await rpc.call('thread/read',{threadId,includeTurns:false},'找不到原生会话，请刷新列表。')
  check(thread.id === threadId && !thread.ephemeral && !thread.parentThreadId && !thread.attachedToThreadId,'会话不匹配。',409)
  await checkThreadPath(home,thread,archived)
  if (provider) check(provider === thread.modelProvider,'原生会话的服务商已改变，请检查配置。',409,'routeChanged')
  return thread
}

async function segments(rpc,home,record,provider,archived = false) {
  const earlier = []
  for (const id of record?.previous || []) earlier.push(await readNative(rpc,home,id,provider,archived))
  return earlier
}

// Validate the entire handoff chain before changing it. Keep the latest
// segment visible until the older ones have all been processed.
async function changeHistory(action,rpc,home,record,thread,archived) {
  const deleting = action === 'deleteChat'
  if (!thread) {
    if (deleting) return removeThread(home,record.id)
    return writeIndex(home,{...record,archived:!archived})
  }
  const earlier = await segments(rpc,home,record,thread.modelProvider,archived)
  const move = archived ? 'thread/unarchive' : 'thread/archive'
  const moved = []
  try {
    for (const {id:threadId} of [...earlier,thread]) {
      if (deleting) {
        await rpc.call('thread/delete',{threadId},'删除失败，请检查 CLI 版本或会话是否被占用。')
      } else {
        await rpc.call(move,{threadId},archived ? '恢复对话失败。' : '归档对话失败。')
      }
      moved.push(threadId)
    }
  } catch (error) {
    if (deleting && moved.length) {
      // Permanent deletes cannot be rolled back. Retry only the remaining IDs.
      await writeIndex(home,{...record,previous:record.previous.slice(moved.length)})
      check(false,'部分交接记录已删除，请重试以删除剩余记录。',409)
    }
    for (const threadId of moved.reverse()) {
      await rpc.call(archived ? 'thread/archive' : 'thread/unarchive',{threadId},'部分记录未能还原，请检查 CLI 会话。')
    }
    throw error
  }
  if (deleting && record) await removeThread(home,record.id)
}

// Only the browser's display window is paged. A summary, handoff or mutation
// still reads every segment, including anchors for text-only supplements.
async function readTranscript(rpc,home,thread,record,blocks,options,archived=false) {
  const count=record && !blocks.length && options.recent
  const ids=record?.previous || []
  const start=count ? Math.max(0,ids.length+1-count) : 0
  const earlier=await segments(rpc,home,{previous:ids.slice(start)},thread.modelProvider,archived)
  const result=await transcript(rpc,thread,blocks,earlier,record,{...options,recent:ids.length?undefined:count})
  const historyCursor=start ? {before:start} : result.nextTurns ? {turns:result.nextTurns} : undefined
  return {...result,historyCursor}
}

// The segment offset is measured from the oldest end. A later handoff can
// append another segment without moving the boundary the user is reading.
async function earlierPage(rpc,home,thread,record,body,capture,projects) {
  const {cursor,recent}=body
  fields(cursor,['before','turns'])
  check(record?.threadId && !record.archived,'对话已变化，请重新打开。',409)
  check(recent===undefined || Number.isInteger(recent) && recent>0 && recent<=100)
  const ids=record.previous || []
  const {before,turns}=cursor
  let start=0, page
  if (turns!==undefined) {
    check(before===undefined && typeof turns==='string' && turns.length>0 && turns.length<4096)
    // A chat which started as a single paged thread may now have rotated.
    page=[ids.length?await readNative(rpc,home,ids[0],thread.modelProvider):thread]
  } else {
    check(Number.isSafeInteger(before) && before>0 && before<=ids.length,'历史位置已变化，请重新打开对话。',409)
    start=recent?Math.max(0,before-recent):0
    page=await segments(rpc,home,{previous:ids.slice(start,before)},thread.modelProvider)
  }
  const activity=await activityOptions(home,record,projects)
  const {messages,nextTurns}=await transcript(rpc,page.at(-1),[],page.slice(0,-1),record,
    {capture,...activity,turnCursor:turns,recent:turns?recent:undefined})
  const historyCursor=start ? {before:start} : nextTurns ? {turns:nextTurns} : undefined
  return {messages,historyCursor,moreHistory:!!historyCursor}
}

export async function priorMessages(rpc,home,record,options={}) {
  const blocks = await supplements(home,record)
  if (options.forSummary) {
    for (const block of blocks) block.messages=completedMessages(block.messages)
  }
  if (!record?.threadId) return blocks.flatMap(b=>b.messages)
  const thread = await readNative(rpc,home,record.threadId)
  const activity=options.capture ? await activityOptions(home,record,options.projects) : {}
  const {messages,last,historyCursor}=await readTranscript(rpc,home,thread,record,blocks,{...options,...activity})
  if (options.page) Object.assign(options.page,{historyCursor,moreHistory:!!historyCursor})
  if (!options.omitTurn) check(last?.id === record.turnId,'原生会话已有更新，请重新打开。',409,'historyChanged')
  return messages
}

// Only the last failed independent review is resumable. Its budget and turn
// boundary must come from the local index, even for pre-checkpoint chats.
export async function restoreAnalysis(rpc,home,record,goal) {
  const {turnId,goalTurns,stats}=record
  const {used,limit,persistent,state}=stats?.goal || {}
  const log=await readAnalyses(home,record.id)
  check(!record.starting && persistent===true && state==='error' && goalTurns?.[turnId]?.state==='error' &&
    log[turnId]?.state==='error' && Number.isInteger(used) && used>=0 && Number.isInteger(limit) &&
    used<limit && limit<=100,'最近一轮没有可重试的独立分析。',409,'historyChanged')
  Object.assign(goal,{used,limit,step:goalTurns[turnId].step})
  if (log.pending?.turn===turnId) {
    const {objective,updates,reports,repeatedChecks,reason}=log.pending
    check(typeof objective==='string' && Array.isArray(updates) && Array.isArray(reports) && reports.length,
      '无法读取上次分析进度。',409)
    Object.assign(goal,{objective,updates,reports,repeatedChecks})
    return reason
  }

  // Older versions only saved results. Walk back exactly the recorded number
  // of automatic continuations, never crossing a missing or ambiguous boundary.
  const messages=await priorMessages(rpc,home,record,{recent:used+1,analyses:log})
  const turns=[]
  for (const m of messages) {
    if (m.role==='user' && !m.steer) turns.push([])
    turns.at(-1)?.push(m)
  }
  const recent=turns.slice(-used-1)
  check(recent.length===used+1 && recent.every(([input,...rest],i)=>
    !!input.goalStep===(i>0) && rest.at(-1)?.goalState) && recent.at(-1).at(-1).analysis?.state==='error',
    '旧记录无法确认原目标范围，请核对历史后继续。',409)
  goal.objective=recent[0][0].text
  for (const [round,items] of recent.entries()) {
    for (const m of items) if (m.steer) goal.update(m.text)
    const answer=items.at(-1)
    goal.used=round
    goal.record({text:items.filter(m=>m.role==='assistant').map(m=>m.text).join('\n\n'),
      steps:answer.steps?.map(step=>({step}))})
    if (answer.analysis?.state==='suggestion') goal.analyzed(answer.analysis)
  }
  return 'legacy'
}

function endsTurn(message) {
  return message.role==='assistant' && !message.interim
}

export function completedMessages(messages) {
  const result = []
  let start = 0
  for (const [i,answer] of messages.entries()) {
    if (!endsTurn(answer)) continue
    if (!answer.error && !answer.stopped && answer.text) {
      for (const {role,text,images} of messages.slice(start,i+1)) {
        if (role==='user' || role==='assistant') result.push({role,text,images})
      }
    }
    start=i+1
  }
  return result
}

// A cold tool-free thread must receive only the visible question/answer
// turns, even when the user switched to it from a tool-enabled thread.
export async function textHistory(rpc,home,record) {
  return completedMessages(await priorMessages(rpc,home,record,{restoreImages:true}))
}

const sourceKinds = ['cli','vscode','appServer','exec']

export class History {
  // Only handles issued for this profile's approved list can open an unbound
  // CLI thread. Native IDs and file names are never accepted from the browser.
  #listed = new Map()
  #sessions

  constructor(sessions) { this.#sessions = sessions }

  async list(rpc,home,body) {
    fields(body,['profile','cursor','query','archived','pinned'])
    const {profile,cursor,query,archived=false} = body
    check(typeof archived === 'boolean')
    check(cursor === undefined || typeof cursor === 'string' && cursor.length < 4096)
    check(query === undefined || typeof query === 'string' && query.length <= 256)
    const pins=new Set()
    if (body.pinned!==undefined) {
      check(Array.isArray(body.pinned) && body.pinned.length<=100 && !query && !cursor && !archived)
      for (const id of body.pinned) {chatId(id);pins.add(id)}
    }
    const params = {limit:60,sortKey:'updated_at',archived,sourceKinds,cursor}
    const page = query
      ? await rpc.call('thread/search',{...params,searchTerm:query},'无法搜索原生会话。')
      : await rpc.call('thread/list',{...params,modelProviders:[]},'无法读取原生会话列表。')
    // A first turn may already be listed by the CLI while the browser shows
    // it as a running job. Snapshot writers before reading completed indexes.
    const active = new Set([...this.#sessions.values()].filter(s=>s.profile === profile).map(s=>s.threadId))
    const records = await indexes(home)
    const byThread = new Map(records.filter(r=>r.threadId).map(r=>[r.threadId,r]))
    const older = new Map(records.flatMap(r=>(r.previous || []).map(id=>[id,r])))
    const seen = new Set()
    const items = []
    for (const result of page.data) {
      const thread = query ? result.thread : result
      if (thread.ephemeral || thread.parentThreadId || thread.attachedToThreadId) continue
      if (!query && older.has(thread.id)) continue
      const record = byThread.get(thread.id) || older.get(thread.id)
      if (record && seen.has(record.id)) continue
      if (record) seen.add(record.id)
      if (!record && (active.has(thread.id) || !thread.preview && !thread.name)) continue
      try {
        chatId(thread.id)
        await checkThreadPath(home,thread,archived)
      } catch { continue }
      const item = summarize(record,thread,profile)
      if (!record) this.#listed.set(profile+':'+item.id,thread.id)
      items.push(item)
    }
    if (!cursor) {
      for (const record of records) {
        // A mixed chat can contain text-only turns absent from the CLI index.
        if (record.threadId ? (seen.has(record.id) || !pins.has(record.id) && (!query || !record.hasText)) : !!record.archived !== archived) continue
        if (query) {
          const blocks = await supplements(home,record)
          if (!blocks.some(b=>b.messages.some(m=>m.text.toLowerCase().includes(query.toLowerCase())))
            && !record.name?.toLowerCase().includes(query.toLowerCase())) continue
        }
        const thread = record.threadId ? await readNative(rpc,home,record.threadId,undefined,archived).catch(()=>null) : null
        if (!record.threadId || thread) items.push(summarize(record,thread,profile))
      }
    }
    return {items,nextCursor:page.nextCursor}
  }

  async action(action,rpc,home,body,projects,capture) {
    if (action === 'listChats') return this.list(rpc,home,body)
    const {id,profile} = body
    chatId(id)
    const options = {openChat:['recent'],earlier:['recent','cursor'],renameChat:['name'],attachChat:['route'],previewChat:['archived'],deleteChat:['archived','native'],
      archiveChat:['native'],restoreChat:['native']}
    fields(body,['profile','id',...(options[action] || [])])
    check(body.archived === undefined || typeof body.archived === 'boolean')
    const archived = action === 'restoreChat' || body.archived === true
    const record = await readThread(home,id)
    const key = profile+':'+id
    const threadId = record ? record.threadId : this.#listed.get(key)
    check(threadId || (record && !!record.archived === archived),'会话不存在，请刷新列表。',404)
    check(body.native === undefined || body.native === !!threadId,'会话类型已变更，请刷新后重试。',409)
    const thread = threadId ? await readNative(rpc,home,threadId,undefined,archived) : null
    if (action==='earlier') return earlierPage(rpc,home,thread,record,body,capture,projects)
    if (action==='teamResult') {
      check(thread && record && !record.archived && !record.starting && !record.pending,'暂无已完成的工具回复。',409)
      const page=await rpc.call('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'full',deferImages:true})
      const last=page.data?.[0]
      check(last?.id===record.turnId && last.status==='completed','最近一轮未完成或已变更，请打开对话核对。',409)
      const reply=last.items.findLast(item=>item.type==='agentMessage' && item.phase!=='commentary' && item.text)
      check(reply,'没有可汇总的最终回复。',409)
      // Include observable evidence only, never raw commands, arguments,
      // patches or terminal output. Shell-only writes may have no patch event.
      const steps=messagesFor(last,[thread.cwd]).at(-1)?.steps || []
      const files=new Set(),checks=[]
      for (const step of steps) {
        if (step.kind==='patch' && step.status==='completed') {
          for (const file of step.files) if (file.path) files.add(file.to || file.path)
        }
        if (step.kind==='browser' || (step.kind==='command' && /(?:test|lint|tsc|build)/.test(step.label))) {
          checks.push(step.label+' · '+step.status)
        }
      }
      return {text:displayText(goalAnswer(reply.text).text,4000),revision:record.revision,
        files:[...files].slice(0,12).map(path=>displayText(path,240)),checks:checks.slice(-10)}
    }
    if (action === 'renameChat') {
      const {name} = body
      check(typeof name === 'string' && name.trim() && name.length <= 80 && !/[\x00-\x1f]/.test(name))
      if (thread) await rpc.call('thread/name/set',{threadId,name},'无法重命名原生会话。')
      else await writeIndex(home,{...record,name})
      return {ok:true}
    }
    if (['archiveChat','restoreChat','deleteChat'].includes(action)) {
      await changeHistory(action,rpc,home,record,thread,archived)
      this.#listed.delete(key)
      return {ok:true}
    }

    check(body.recent===undefined || Number.isSafeInteger(body.recent) && body.recent>=1 && body.recent<=10000)
    const blocks = await supplements(home,record)
    const preview = action === 'previewChat'
    const activity=thread ? await activityOptions(home,record,projects,preview) : {}
    const {messages,last,historyCursor} = thread
      ? await readTranscript(rpc,home,thread,record,blocks,
          {capture:preview ? undefined : capture,includeNotes:true,...activity,recent:body.recent},archived)
      : {messages:blocks.flatMap(b=>b.messages)}
    if (preview) return {messages:messages.map(({role,text,steer,handoff,handoffNote,stopped,goalStep,goalState,analysis})=>({role,text,steer,handoff,handoffNote,stopped,goalStep,goalState,analysis}))}
    // Older indexes didn't recognize rejected compaction. Recover only from
    // the latest native turn so a past failure cannot rotate a healthy thread.
    const recovered = record && last?.status==='failed' && !relayHandoff(record.stats) && relayHandoff(turnError(last.error,false,profile))
    if (recovered) record.stats={...record.stats,...recovered}
    const chat = {...summarize(record,thread,profile),messages,model:'',effort:'',
      revision:record?.revision ?? messages.filter(endsTurn).length,route:record?.route,stats:record?.stats}
    if (body.recent) Object.assign(chat,{historyCursor,moreHistory:!!historyCursor})
    if (record?.leadTeam) chat.leadTeam=record.leadTeam
    if (chat.stats) {
      // Show current handoff settings even on chats last opened under older policies.
      const current=await readPolicy(home,profile).catch(()=>null)
      chat.stats={...chat.stats,contextDue:!!current && contextDue(current.policy,chat.stats),force:current?.policy.auto ? current.policy.force : null}
      delete chat.stats.rotate
      delete chat.stats.limit
    }
    if (record?.stats && messages.at(-1)?.role === 'assistant' && (!last || last.id === record.turnId)) {
      messages.at(-1).usage = record.stats.turnTokens
    }
    if (thread && record?.project === undefined) {
      const detached = record && /^codex-web-/.test(basename(thread.cwd))
      chat.project = detached ? null : await projects.describe(thread.cwd)
      if (!detached && !chat.project) chat.readOnly = '原工作目录不可用，此对话仅供查看。'
      if (chat.project && record?.additional?.length) {
        chat.project.extra = record.additional.map(id=>({id,name:'附加目录'}))
      }
    }
    chat.mode = isElevatedMode(record?.mode) ? undefined : record?.mode
    chat.sensitiveTool=!!record?.sensitiveTool
    if (!record) {
      const { providers, defaultProvider } = await providerData(rpc)
      const provider = providers.find(p=>p.id===defaultProvider)
      if (!provider || provider.id !== thread.modelProvider || !profileName(thread.modelProvider)) {
        chat.readOnly = '此会话使用其他服务商，请先切换回原服务商。'
      } else {
        chat.route = conversationRoute(profile,provider,chat.project?.id)
        chat.confirmProvider = [profile,provider.name,provider.host].filter(Boolean).join(' · ')
      }
    }
    if (action==='openChat' && thread && chat.project?.id && !chat.readOnly) {
      chat.suggestRoot = await projects.suggest(chat.project.id,thread.cwd)
    }
    if (thread && !last) chat.readOnly = '该会话暂无可继续的轮次。'
    if (action === 'attachChat') {
      check(!record && thread && !chat.readOnly && chat.confirmProvider && body.route === chat.route,
        '当前配置或服务商已变化，请重新打开对话。',409)
      await writeIndex(home,{id,threadId,turnId:last.id,revision:chat.revision,route:chat.route,
        project:chat.project,additional:[],mode:'workspace'})
      this.#listed.delete(key)
    } else if (record && last && (last.id !== record.turnId || record.starting || recovered)) {
      // Another client appended a turn. Only advance after reading its contents.
      chat.revision = record.revision+1
      await writeIndex(home,{...record,starting:false,turnId:last.id,revision:chat.revision})
    }
    return chat
  }
}
