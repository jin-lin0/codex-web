import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { projectActivity } from './activity.js'
import { check, fields, chatId, profileName } from './validation.js'
import { providerData } from './profiles.js'
import { checkThreadPath, indexes, readThread, removeThread, supplements, writeIndex } from './threads.js'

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

// Only project the same public text and summaries as the live event stream.
// Never pass through raw tool parameters, output, patches or hidden instructions.
function messagesFor(turn, cwd) {
  const users = [], replies = [], steps = []
  const observe = projectActivity([cwd], e => { steps[e.index] = e.step })
  for (const item of turn.items) {
    if (item.type === 'userMessage') {
      for (const part of item.content) {
        if (part.type === 'text' && typeof part.text === 'string') users.push(part.text)
        if (part.type === 'image' || part.type === 'localImage') users.push('[图片]')
      }
    }
    if (item.type === 'agentMessage' && item.text) replies.push(item.text)
    observe('item/completed',{item})
  }
  if (!users.length) return []
  const answer = {role:'assistant',text:replies.join('\n\n')}
  if (steps.length) answer.steps = steps
  if (turn.status !== 'completed' || !answer.text) answer.stopped = true
  return [{role:'user',text:users.join('\n')},answer]
}

async function transcript(rpc, thread, blocks) {
  const messages = []
  const extra = new Map(blocks.map(b => [b.after,b.messages]))
  function append(after) {
    for (const item of extra.get(after) || []) messages.push(item)
    extra.delete(after)
  }
  append(null)
  let cursor, last
  do {
    const page = await rpc.call('thread/turns/list',{
      threadId:thread.id, cursor, limit:50, sortDirection:'asc', itemsView:'full',deferImages:true
    },'读取原生会话失败。')
    for (const turn of page.data) {
      messages.push(...messagesFor(turn, thread.cwd))
      append(turn.id)
      last = turn
    }
    cursor = page.nextCursor
  } while (cursor)
  check(!extra.size,'原生会话已回退，无法定位仅聊天记录。',409)
  return {messages,last}
}

export async function readNative(rpc,home,threadId,provider) {
  const {thread} = await rpc.call('thread/read',{threadId,includeTurns:false},'找不到原生会话，请刷新列表。')
  check(thread.id === threadId && !thread.ephemeral && !thread.parentThreadId,'会话不匹配。',409)
  await checkThreadPath(home,thread)
  if (provider) check(provider === thread.modelProvider,'原生会话的服务商已改变，请检查配置。',409,'routeChanged')
  return thread
}

function completedMessages(messages) {
  const result = []
  for (let i = 1; i < messages.length; i += 2) {
    const user = messages[i-1], answer = messages[i]
    if (answer.error || answer.stopped || !answer.text) continue
    result.push({role:'user', text:user.text}, {role:'assistant', text:answer.text})
  }
  return result
}

// A cold text-only thread must receive only the visible question/answer
// pairs, even when the user switched to it from a tool-enabled thread.
export async function textHistory(rpc,home,record) {
  const blocks = await supplements(home,record)
  if (!record.threadId) return completedMessages(blocks.flatMap(b=>b.messages))
  const thread = await readNative(rpc,home,record.threadId)
  const {messages,last} = await transcript(rpc,thread,blocks)
  check(last?.id === record.turnId,'原生会话已有更新，请重新打开。',409,'historyChanged')
  return completedMessages(messages)
}

const sourceKinds = ['cli','vscode','appServer','exec']

export class History {
  // Only handles issued for this profile's approved list can open an unbound
  // CLI thread. Native IDs and file names are never accepted from the browser.
  #listed = new Map()
  #sessions

  constructor(sessions) { this.#sessions = sessions }

  async list(rpc,home,body) {
    fields(body,['profile','cursor','query'])
    const {profile,cursor,query} = body
    check(cursor === undefined || typeof cursor === 'string' && cursor.length < 4096)
    check(query === undefined || typeof query === 'string' && query.length <= 256)
    const params = {limit:60,sortKey:'updated_at',archived:false,sourceKinds,cursor}
    const page = query
      ? await rpc.call('thread/search',{...params,searchTerm:query},'无法搜索原生会话。')
      : await rpc.call('thread/list',{...params,modelProviders:[]},'无法读取原生会话列表。')
    // A first turn may already be listed by the CLI while the browser shows
    // it as a running job. Snapshot writers before reading completed indexes.
    const active = new Set([...this.#sessions.values()].filter(s=>s.profile === profile).map(s=>s.threadId))
    const records = await indexes(home)
    const byThread = new Map(records.filter(r=>r.threadId).map(r=>[r.threadId,r]))
    const items = []
    for (const result of page.data) {
      const thread = query ? result.thread : result
      if (thread.ephemeral || thread.parentThreadId || thread.attachedToThreadId) continue
      const record = byThread.get(thread.id)
      if (!record && (active.has(thread.id) || !thread.preview && !thread.name)) continue
      try {
        chatId(thread.id)
        await checkThreadPath(home,thread)
      } catch { continue }
      const item = summarize(record,thread,profile)
      if (!record) this.#listed.set(profile+':'+item.id,thread.id)
      items.push(item)
    }
    if (!cursor) {
      for (const record of records) {
        if (record.threadId || record.archived) continue
        if (query) {
          const blocks = await supplements(home,record)
          if (!blocks.some(b=>b.messages.some(m=>m.text.toLowerCase().includes(query.toLowerCase())))
            && !record.name?.toLowerCase().includes(query.toLowerCase())) continue
        }
        items.push(summarize(record,null,profile))
      }
    }
    return {items,nextCursor:page.nextCursor}
  }

  async action(action,rpc,home,body,projects) {
    if (action === 'listChats') return this.list(rpc,home,body)
    const {id,profile} = body
    chatId(id)
    fields(body,['profile','id',...(action==='renameChat' ? ['name'] : action==='attachChat' ? ['route'] : [])])
    const record = await readThread(home,id)
    const key = profile+':'+id
    const threadId = record ? record.threadId : this.#listed.get(key)
    check((record || threadId) && !record?.archived,'会话不存在，请刷新列表。',404)
    const thread = threadId ? await readNative(rpc,home,threadId) : null
    if (action === 'renameChat') {
      const {name} = body
      check(typeof name === 'string' && name.trim() && name.length <= 80 && !/[\x00-\x1f]/.test(name))
      if (thread) await rpc.call('thread/name/set',{threadId,name},'无法重命名原生会话。')
      else await writeIndex(home,{...record,name})
      return {ok:true}
    }
    if (action === 'archiveChat') {
      if (thread) {
        await rpc.call('thread/archive',{threadId},'原生会话归档失败。')
        this.#listed.delete(key)
      } else await removeThread(home,id)
      return {ok:true}
    }

    const blocks = await supplements(home,record)
    const {messages,last} = thread ? await transcript(rpc,thread,blocks) : {messages:blocks.flatMap(b=>b.messages)}
    const chat = {...summarize(record,thread,profile),messages,model:'',effort:'',
      revision:record?.revision ?? messages.length/2,route:record?.route}
    if (thread && record?.project === undefined) {
      const detached = record && /^codex-web-/.test(basename(thread.cwd))
      chat.project = detached ? null : await projects.describe(thread.cwd)
      if (!detached && !chat.project) chat.readOnly = '原工作目录不可用，此对话仅供查看。'
      if (chat.project && record?.additional?.length) {
        chat.project.extra = record.additional.map(id=>({id,name:'附加目录'}))
      }
    }
    chat.mode = record?.mode === 'enhanced' ? undefined : record?.mode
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
    if (thread && !last) chat.readOnly = '该会话暂无可继续的轮次。'
    if (action === 'attachChat') {
      check(!record && thread && !chat.readOnly && chat.confirmProvider && body.route === chat.route,
        '当前配置或服务商已变化，请重新打开对话。',409)
      await writeIndex(home,{id,threadId,turnId:last.id,revision:chat.revision,route:chat.route,
        project:chat.project,additional:[],mode:'workspace'})
      this.#listed.delete(key)
    } else if (record && last && last.id !== record.turnId) {
      // Another client appended a turn. Only advance after reading its contents.
      chat.revision = record.revision+1
      await writeIndex(home,{...record,turnId:last.id,revision:chat.revision})
    }
    return chat
  }
}
